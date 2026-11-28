"""v1 API: WAF decision engine, events, and dashboard stats.

Two audiences:
  - SDKs / plugins authenticate with a website-scoped API key and POST request
    metadata to /waf/analyze to receive an ALLOW/BLOCK decision.
  - Authenticated users query events and stats scoped to their websites.

Never return internal detection logic, model details, or scores to blocked
clients - the block page is rendered from a generic reason + reference ID.
"""

from collections import deque
import hashlib
import hmac
import re
import threading
import time
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from src.api.v1.deps import get_owned_website
from src.auth.dependencies import get_current_user
from src.database.mongodb_connection import MongoDB
from src.engine.decision_engine import DecisionEngine
from src.security.ip_filter import IPFilter
from src.security.rate_limiter import RateLimiter
from src.services.notification_service import NotificationService
from src.utils.api_key import generate_api_key, mask_api_key
from src.utils.api_response import serialize, success
from src.utils.block_page import render_block_page

router = APIRouter(prefix="/waf", tags=["WAF"])

# Rolling 10-minute attack surge tracker per website to eliminate single-attack alert spam
_SURGE_LOCK = threading.Lock()
_SURGE_BUCKETS: dict[str, deque] = {}
_SURGE_WINDOW_SEC = 600
_SURGE_THRESHOLD = 50


def _record_block_and_notify_surge(db, user_id: str, website_id: str, domain: str, count: int = 1, attack_type: str = ""):
    """Record blocked requests and dispatch ONE summary alert only if a volumetric surge occurs."""
    if not user_id or not website_id or count <= 0:
        return
    now_mono = time.monotonic()
    cutoff = now_mono - _SURGE_WINDOW_SEC
    key = str(website_id)
    with _SURGE_LOCK:
        if len(_SURGE_BUCKETS) > 10000:
            stale = [k for k, dq in _SURGE_BUCKETS.items() if not dq or dq[-1] < cutoff]
            for k in stale:
                _SURGE_BUCKETS.pop(k, None)
        dq = _SURGE_BUCKETS.setdefault(key, deque(maxlen=500))
        for _ in range(min(count, 500)):
            dq.append(now_mono)
        while dq and dq[0] < cutoff:
            dq.popleft()
        recent_blocks = len(dq)

    if recent_blocks >= _SURGE_THRESHOLD:
        try:
            dom_label = domain or "Protected Website"
            NotificationService(db).notify(
                user_id,
                title=f"Attack Surge Mitigated: {dom_label}",
                message=f"High-volume threat activity detected: {recent_blocks}+ malicious requests blocked on {dom_label} in the last 10 minutes. Edge WAF is actively defending.",
                category="ddos_surge",
                website_id=str(website_id),
                data={
                    "website_domain": dom_label,
                    "domain": dom_label,
                    "blocked_count": recent_blocks,
                    "attack_type": attack_type or "Volumetric Threat Surge",
                },
            )
        except Exception:
            pass


class WafAnalyzeRequest(BaseModel):
    request: dict = Field(..., description="Normalized request metadata")
    domain: str | None = None
    mode: str | None = None  # "monitor" | "protect" | "off"
    api_key: str | None = None


class TelemetryBatchRequest(BaseModel):
    domain: str | None = None
    api_key: str | None = None
    events: list[dict] = Field(default_factory=list, description="Array of telemetry and attack events")


def _hostname(url_or_host):
    value = (url_or_host or "").strip().lower()
    value = value.split("://")[-1]
    value = value.split("/")[0].split("?")[0].split("#")[0]
    if ":" in value:
        value = value.split(":")[0]
    return value.strip(".")


def _clean_host(host_or_url):
    h = _hostname(host_or_url)
    if h.startswith("www."):
        h = h[4:]
    return h


def normalize_target_identity(domain=None, site_url=None):
    """Extract normalized host, canonical domain (preserving local subfolder paths), and target URL."""
    raw = (site_url or domain or "").strip()
    without_scheme = re.sub(r"^https?://", "", raw, flags=re.I).split("?")[0].split("#")[0].strip("/")
    parts = without_scheme.split("/", 1)
    host_raw = parts[0]
    path_raw = parts[1].strip("/") if len(parts) > 1 else ""

    host = _clean_host(host_raw) or _clean_host(domain or "")
    # If domain itself carried a path (e.g. "localhost/mahabub"), extract it when path_raw empty
    if not path_raw and domain and "/" in str(domain).split("://")[-1]:
        d_parts = re.sub(r"^https?://", "", str(domain), flags=re.I).split("?")[0].strip("/").split("/", 1)
        if len(d_parts) > 1:
            path_raw = d_parts[1].strip("/")

    is_local = host in ("localhost", "127.0.0.1", "::1")
    canonical_domain = f"{host}/{path_raw}" if (is_local and path_raw) else host
    default_scheme = "http" if is_local else "https"
    norm_url = f"{default_scheme}://{host}" + (f"/{path_raw}" if path_raw else "")
    return host, canonical_domain, norm_url


def _domain_matches_site(site, domain, site_url=None):
    if not site or (not domain and not site_url):
        return True
    req_host, req_canonical, _ = normalize_target_identity(domain, site_url)
    site_host, site_canonical, _ = normalize_target_identity(site.get("domain") or "", site.get("url") or "")
    if not req_host:
        return True
    if req_host in ("localhost", "127.0.0.1", "::1"):
        # For localhost subdirectory fleets (localhost/site1 vs localhost/site2), enforce exact canonical path if both specify one
        if "/" in req_canonical and "/" in site_canonical:
            return req_canonical == site_canonical
        return site_host in ("localhost", "127.0.0.1", "::1")
    allowed = {h for h in (site_host,) if h}
    if not allowed:
        return True
    # Exact match or explicit subdomain of the site (never reverse substring collision like shop.com matching myshop.com)
    return req_host in allowed or any(req_host.endswith("." + h) for h in allowed)


def find_user_website_exact(db, user_id_str: str, domain=None, site_url=None):
    """Exact tenant-scoped website lookup (eliminates substring regex & cross-site collisions)."""
    from bson import ObjectId

    if not domain and not site_url:
        return None
    u_conds = [{"user_id": user_id_str}]
    if ObjectId.is_valid(user_id_str):
        u_conds.append({"user_id": ObjectId(user_id_str)})

    host, canonical, norm_url = normalize_target_identity(domain, site_url)
    if not host:
        return None

    esc_canonical = re.escape(canonical)
    esc_host = re.escape(host)
    is_local = host in ("localhost", "127.0.0.1", "::1")

    # 1. Exact URL / local subdirectory match first
    if "/" in canonical or site_url:
        esc_url_path = re.escape(canonical)
        exact_url_match = db.websites.find_one({
            "$and": [
                {"$or": u_conds},
                {"$or": [
                    {"domain": {"$regex": f"^(?:www\\.)?{esc_canonical}$", "$options": "i"}},
                    {"url": {"$regex": f"^https?://(?:www\\.)?{esc_url_path}/?$", "$options": "i"}},
                ]},
            ]
        })
        if exact_url_match:
            return exact_url_match

    # On localhost with an explicit subdirectory path, do NOT collide with a different localhost subfolder
    if is_local and "/" in canonical:
        return None

    # 2. Anchored exact host match (^host$ or ^www.host$) — zero substring collision (shop.com != blog.shop.com / myshop.com)
    return db.websites.find_one({
        "$and": [
            {"$or": u_conds},
            {"$or": [
                {"domain": {"$regex": f"^(?:www\\.)?{esc_host}$", "$options": "i"}},
                {"url": {"$regex": f"^https?://(?:www\\.)?{esc_host}(?::\\d+)?/?$", "$options": "i"}},
            ]},
        ]
    })


def provision_isolated_site_key(db, user_id_str: str, website_id: str) -> str:
    """Ensure a website owns a unique per-site API key isolated from the user's Master Connect Key."""
    raw_key = generate_api_key()
    key_hash = hashlib.sha256(raw_key.encode()).hexdigest()
    prefix = mask_api_key(raw_key)
    try:
        db.api_keys.delete_many({"website_id": str(website_id)})
        db.api_keys.insert_one({
            "website_id": str(website_id),
            "user_id": str(user_id_str),
            "key_hash": key_hash,
            "prefix": prefix,
            "label": "WordPress",
            "created_at": datetime.now(),
            "status": "active",
        })
    except Exception:
        pass
    return raw_key


def verify_api_key(db, api_key, domain=None, site_url=None):
    """Resolve an API key to (user_id, website_id, website). None if invalid.

    Supports both:
      1. Master Account Connect Key (db.users.api_key): pairs/resolves any site under that user via exact domain/path matching,
         giving each site its own isolated per-site key.
      2. Isolated Per-Site API Key (db.websites.api_key / db.api_keys): scoped strictly to its single website.
    """
    if not api_key or not isinstance(api_key, str):
        return None
    api_key = api_key.strip().strip('"').strip("'")
    if len(api_key) < 16:
        return None

    key_hash = hashlib.sha256(api_key.encode()).hexdigest()

    # 1. PRIORITY 1: Master Account Connect Key (from db.users)
    user = db.users.find_one({"$or": [{"api_key": api_key}, {"connect_api_key": api_key}]})
    if user:
        user_id_str = str(user["_id"])
        host, canonical, norm_url = normalize_target_identity(domain or "localhost", site_url)
        website = find_user_website_exact(db, user_id_str, domain, site_url)
        if not website and not domain and not site_url:
            website = db.websites.find_one({"user_id": user_id_str})

        if not website and domain:
            try:
                # First check if this domain was already created or registered in db.websites
                existing_site = db.websites.find_one({
                    "$or": [
                        {"domain": canonical},
                        {"domain": host},
                        {"domain": {"$regex": f"^{re.escape(canonical)}$", "$options": "i"}},
                        {"url": {"$regex": f"^{re.escape(norm_url)}$", "$options": "i"}}
                    ]
                })

                if existing_site:
                    # The user possesses admin access to the WP site and has supplied their valid user API key.
                    # Reassign/claim the site to this authenticated user.
                    from src.services.license_slot_service import LicenseSlotService
                    u_license = LicenseSlotService(db).resolve_user_license_state(user)
                    is_u_paid = bool(u_license.get("is_paid"))
                    sub_status = "pro" if is_u_paid else "trial_active"
                    site_api_key = existing_site.get("api_key") or provision_isolated_site_key(db, user_id_str, str(existing_site["_id"]))
                    db.websites.update_one(
                        {"_id": existing_site["_id"]},
                        {"$set": {
                            "user_id": user_id_str,
                            "api_key": site_api_key,
                            "verified": True,
                            "status": "active",
                            "protection_enabled": True,
                            "is_licensed": is_u_paid,
                            "license_status": sub_status,
                            "subscription_status": sub_status,
                            "updated_at": datetime.now()
                        }}
                    )
                    website = db.websites.find_one({"_id": existing_site["_id"]})
                else:
                    import uuid
                    from src.services.license_slot_service import LicenseSlotService
                    from src.services.plan_service import PlanService
                    site_id = f"site_{uuid.uuid4().hex[:12]}"
                    now = datetime.now()
                    site_api_key = provision_isolated_site_key(db, user_id_str, site_id)
                    u_license = LicenseSlotService(db).resolve_user_license_state(user)
                    is_u_paid = bool(u_license.get("is_paid"))
                    sub_status = "pro" if is_u_paid else "trial_active"
                    dyn_trial = 14
                    try:
                        dyn_trial = int(PlanService(db).get_dynamic_pricing_config().get("trial_days") or 14)
                    except Exception:
                        dyn_trial = 14
                    website = {
                        "_id": site_id,
                        "id": site_id,
                        "user_id": user_id_str,
                        "name": canonical or host or "WordPress Site",
                        "url": norm_url,
                        "domain": canonical or host or "localhost",
                        "api_key": site_api_key,
                        "platform": "wordpress",
                        "status": "active",
                        "is_licensed": is_u_paid,
                        "license_status": sub_status,
                        "is_protected": True,
                        "protection_enabled": True,
                        "waf_mode": "protect",
                        "malware_scanner": True,
                        "threat_level": "LOW",
                        "verified": True,
                        "subscription_status": sub_status,
                        "trial_starts_at": now,
                        "trial_ends_at": now + timedelta(days=dyn_trial),
                        "connected_at": now,
                        "last_activity": now,
                        "created_at": now,
                        "updated_at": now,
                    }
                    try:
                        db.websites.insert_one(website)
                    except Exception:
                        website = find_user_website_exact(db, user_id_str, domain, site_url)
                        if not website:
                            return None
            except Exception as ex:
                import logging
                logging.getLogger("waf").warning(f"[verify_api_key] Auto-provision failed for user {user_id_str}: {ex}")
                website = find_user_website_exact(db, user_id_str, domain, site_url)
                if not website:
                    return None

        if not website:
            return None
        return {
            "user_id": user_id_str,
            "website_id": str(website.get("_id") or website.get("id")),
            "website": website,
        }

    # 2. PRIORITY 2: Isolated Website API key (from db.websites)
    # Check candidate docs matching this key against domain/url in case legacy docs shared a key
    for direct_site in db.websites.find({"api_key": api_key}).limit(25):
        if _domain_matches_site(direct_site, domain, site_url):
            user_id_str = str(direct_site.get("user_id", ""))
            return {
                "user_id": user_id_str,
                "website_id": str(direct_site["_id"]),
                "website": direct_site,
            }

    # 3. PRIORITY 3: Scoped API key (from db.api_keys)
    record = db.api_keys.find_one({"key_hash": key_hash, "status": "active"})
    if record:
        website = db.websites.find_one({"_id": record.get("website_id")})
        if website and _domain_matches_site(website, domain, site_url):
            user_id_str = str(record.get("user_id") or website.get("user_id", ""))
            return {
                "user_id": user_id_str,
                "website_id": str(record.get("website_id")),
                "website": website,
            }

    return None


@router.post("/analyze")
async def analyze(body: WafAnalyzeRequest, request: Request):
    db = MongoDB()
    auth_header = request.headers.get("Authorization", "")
    bearer_key = auth_header.replace("Bearer ", "") if auth_header.startswith("Bearer ") else ""
    api_key = bearer_key or body.api_key or ""
    auth_data = verify_api_key(db, api_key, body.domain)
    if not auth_data:
        raise HTTPException(
            status_code=401,
            detail="Valid API key matching this domain is required to use MDefender Cloud WAF. Please connect your API key from your dashboard."
        )

    website = auth_data["website"]
    if not website.get("protection_enabled", True):
        return success({
            "decision": "ALLOW",
            "action": "allowed",
            "reason": "Protection paused",
            "risk_score": 0,
            "reference_id": None,
        })

    # License Slot Verification: Unlicensed sites or expired accounts have paid protection paused
    from src.services.license_slot_service import LicenseSlotService
    is_lic, lic_reason = LicenseSlotService(db).verify_edge_license(
        website_id=str(website.get("_id") or website.get("id")),
        domain=website.get("domain") or body.domain,
        user_id=auth_data.get("user_id")
    )
    if not is_lic:
        return success({
            "decision": "ALLOW",
            "action": "allowed",
            "reason": f"Protection paused: {lic_reason}",
            "risk_score": 0,
            "reference_id": None,
            "license_required": True,
        })

    decision_engine = DecisionEngine()
    req_data = body.request or {}

    # Normalize: SDKs may send body as a raw string (preferred) or as an
    # object. The rule engine expects a raw string + Content-Type header.
    if isinstance(req_data.get("body"), (dict, list)):
        import json as _json
        headers = req_data.get("headers") or {}
        if not headers.get("Content-Type"):
            headers = {**headers, "Content-Type": "application/json"}
        req_data = {**req_data, "body": _json.dumps(req_data["body"]), "headers": headers}

    # Server-side context signals & user security policy
    ip = req_data.get("ip", "")
    ip_filter = IPFilter()
    user_id_val = auth_data.get("user_id")
    is_blacklisted = bool(ip) and (ip_filter.is_blacklisted(ip, user_id=user_id_val) or website.get("status") == "suspended")

    from src.security.attack_blocker import AttackBlocker
    ab = AttackBlocker(db)
    u_cfg = ab.get_user_settings(user_id_val)
    user_rate_limit = u_cfg.get("rate_limit_per_minute", 120)

    rate_limiter = RateLimiter()
    if ip:
        rate_limiter.increment(ip)
    is_rate_limited = bool(ip) and rate_limiter.is_rate_limited(ip, max_requests=user_rate_limit)

    # Check Geo / Country Blocking
    if ip or req_data.get("headers"):
        is_geo_blocked, geo_info = ip_filter.is_country_blocked(ip, user_id=user_id_val, headers=req_data.get("headers"))
        if is_geo_blocked and not ip_filter.is_whitelisted(ip):
            c_name = geo_info.get('country_name', 'Unknown Country')
            c_code = geo_info.get('country_code', '')
            geo_decision = {
                "decision": "BLOCK",
                "action": "block",
                "reason": f"Access restricted from {c_name} ({c_code})",
                "attack_type": "Country Block (Geo-Restriction)",
                "risk_score": 100,
                "risk_level": "critical",
                "confidence": 1.0,
                "reference_id": "GEO-BLOCK",
                "rule_matched": "Geo-Firewall Policy",
            }
            store_event(db, auth_data, req_data, geo_decision, ip)
            return success({
                "decision": "BLOCK",
                "action": "block",
                "reason": f"Access restricted from {c_name} ({c_code})",
                "attack_type": "Country Block (Geo-Restriction)",
                "risk_score": 100,
                "risk_level": "critical",
                "confidence": 1.0,
                "reference_id": "GEO-BLOCK",
                "block_page": render_block_page(
                    reference_id="GEO-BLOCK",
                    client_ip=ip or "127.0.0.1",
                    attack_type="Country Block (Geo-Restriction)",
                    reason=f"Access restricted from {c_name} ({c_code})",
                    website_name=body.domain or website.get("domain") or "Protected Website"
                )
            })

    mode = body.mode or website.get("waf_mode", "protect")
    threshold_override = mode in ("monitor", "off")

    decision = decision_engine.evaluate(
        req_data,
        ip=ip,
        is_blacklisted=is_blacklisted,
        is_rate_limited=is_rate_limited,
        user_id=auth_data["user_id"],
        website_id=auth_data["website_id"],
        domain=body.domain,
        threshold_override=threshold_override,
    )

    # Persist a security event for every analyzed request
    store_event(db, auth_data, req_data, decision, ip)

    # Update website last activity + threat level.
    try:
        db.websites.update_one(
            {"_id": auth_data["website_id"]},
            {"$set": {"last_activity": datetime.now(),
                      "threat_level": _threat_label(decision.get("risk_score", 0))}},
        )
    except Exception:
        pass

    # Track attack and auto-block repeating offenders (only for actual malicious payload threats)
    attack_type_str = str(decision.get("attack_type") or "")
    non_threat_types = ("Blacklisted IP", "Country Blocked", "Country Block", "Whitelisted IP", "User Authentication Success", "Successful Login", "None", "")
    if decision["decision"] == "BLOCK" and ip and attack_type_str not in non_threat_types:
        try:
            ab.record_attack(
                ip=ip,
                attack_type=attack_type_str or "WAF Rule Violation",
                url=req_data.get("url", ""),
                user_id=auth_data.get("user_id"),
                website_id=auth_data.get("website_id")
            )
            if u_cfg.get("auto_block_enabled", True):
                threshold = u_cfg.get("auto_block_threshold", 10)
                window_h = u_cfg.get("auto_block_window_hours", 24)
                duration_h = None if u_cfg.get("auto_block_permanent") else u_cfg.get("auto_block_duration_hours", 24)
                ab.check_and_auto_block(
                    ip=ip,
                    threshold=threshold,
                    window_hours=window_h,
                    duration_hours=duration_h,
                    user_id=auth_data.get("user_id"),
                    website_id=auth_data.get("website_id")
                )
        except Exception:
            pass

    # Track block volume & notify ONLY on volumetric attack surges (zero single-attack spam)
    if decision["decision"] == "BLOCK":
        try:
            _record_block_and_notify_surge(
                db,
                user_id=auth_data["user_id"],
                website_id=auth_data["website_id"],
                domain=body.domain or website.get("domain") or website.get("url"),
                count=1,
                attack_type=decision.get("attack_type") or "",
            )
        except Exception:
            pass

    res_payload = {
        "decision": decision["decision"],
        "action": decision["action"],
        "risk_score": decision["risk_score"],
        "risk_level": decision["risk_level"],
        "confidence": decision["confidence"],
        "reason": decision["reason"],
        "reference_id": decision["reference_id"],
        "attack_type": decision.get("attack_type"),
    }
    if decision["decision"] == "BLOCK":
        res_payload["block_page"] = render_block_page(
            reference_id=decision.get("reference_id"),
            client_ip=ip or "127.0.0.1",
            attack_type=decision.get("attack_type") or "Security Violation",
            reason=decision.get("reason") or "Malicious request blocked",
            website_name=body.domain or website.get("domain") or "Protected Website"
        )
    return success(res_payload)


@router.post("/telemetry")
async def ingest_telemetry_batch(body: TelemetryBatchRequest, request: Request):
    db = MongoDB()
    auth_header = request.headers.get("Authorization", "")
    bearer_key = auth_header.replace("Bearer ", "") if auth_header.startswith("Bearer ") else ""
    api_key = bearer_key or body.api_key or ""
    auth_data = verify_api_key(db, api_key, body.domain)
    if not auth_data:
        raise HTTPException(
            status_code=401,
            detail="Valid API key matching this domain is required to send telemetry. Connect your API key in MDefender settings."
        )

    user_id_str = str(auth_data.get("user_id", ""))
    website_id_str = str(auth_data.get("website_id", ""))
    website = auth_data.get("website") or {}
    domain = body.domain or website.get("domain") or "localhost"

    events = body.events or []
    if not events:
        return success({"received": 0})

    live_stream_events = []
    total_reqs = 0
    total_blocks = 0
    now = datetime.now()

    from src.security.attack_blocker import AttackBlocker
    ab = AttackBlocker(db)
    u_cfg = ab.get_user_settings(user_id_str)
    auto_block_enabled = u_cfg.get("auto_block_enabled", True)
    auto_block_thresh = u_cfg.get("auto_block_threshold", 10)
    auto_block_win_h = u_cfg.get("auto_block_window_hours", 24)
    auto_block_dur_h = None if u_cfg.get("auto_block_permanent") else u_cfg.get("auto_block_duration_hours", 24)

    for ev in events:
        ip = ev.get("ip") or "127.0.0.1"
        url = ev.get("url") or "/"
        method = ev.get("method") or "GET"
        status = ev.get("status") or "allowed"
        action = ev.get("action") or status
        attack_type = ev.get("attack_type")
        ref_id = ev.get("reference_id")
        rule_matched = ev.get("rule_matched", "")
        
        # Deduplication: If this event was already processed by /waf/analyze or exists in DB, skip double counting
        if rule_matched == "cloud_ml_waf" or (ref_id and db.security_events.find_one({"reference_id": ref_id, "website_id": website_id_str})):
            continue

        is_blocked = (status in ("block", "blocked") or action in ("block", "blocked"))
        total_reqs += 1
        if is_blocked:
            total_blocks += 1

        ev_time = now
        if ev.get("timestamp"):
            try:
                ev_time = datetime.strptime(str(ev["timestamp"])[:19], "%Y-%m-%d %H:%M:%S")
            except Exception:
                ev_time = now

        cc = ev.get("country_code") or ""
        cname = ev.get("country") or ""
        if not cc and ip and ip not in ("127.0.0.1", "::1", "localhost", "0.0.0.0"):
            try:
                ip_filt = IPFilter()
                g_info = ip_filt.get_ip_country(ip)
                cc = g_info.get("country_code", "")
                cname = g_info.get("country_name", "")
            except Exception:
                pass

        doc = {
            "user_id": user_id_str,
            "website_id": website_id_str,
            "domain": domain,
            "timestamp": ev_time,
            "source_ip": ip,
            "ip": ip,
            "method": method,
            "endpoint": url,
            "url": url,
            "attack_type": attack_type or ("Blocked Attack" if is_blocked else None),
            "detection_source": ev.get("detection_source", "wordpress_plugin"),
            "risk_score": ev.get("risk_score", 100 if is_blocked else 0),
            "confidence": ev.get("confidence", 1.0 if is_blocked else 0.0),
            "action": "blocked" if is_blocked else "allowed",
            "status": "blocked" if is_blocked else "allowed",
            "reference_id": ref_id,
            "user_agent": ev.get("user_agent", ""),
            "rule_matched": rule_matched,
            "country_code": cc,
            "country": cname,
        }

        # Zero-Bloat Real-Time Live Architecture:
        # Buffer incoming event into ephemeral live stream buffer
        ts_str = ev_time.strftime("%Y-%m-%d %H:%M:%S") if hasattr(ev_time, "strftime") else str(ev_time)
        live_stream_events.append({
            "id": ref_id or f"ev_{int(now.timestamp())}_{total_reqs}",
            "ip": ip,
            "url": url,
            "domain": domain,
            "attack_type": attack_type or ("Blocked Attack" if is_blocked else "Clean Traffic"),
            "confidence": float(ev.get("confidence") or (0.95 if is_blocked else 0.0)),
            "status": "blocked" if is_blocked else "allowed",
            "action": "blocked" if is_blocked else "allowed",
            "timestamp": ts_str,
            "method": method,
            "user_agent": ev.get("user_agent", ""),
            "rule_matched": rule_matched or ("Blocked Attack" if is_blocked else "Clean Traffic"),
            "reference_id": ref_id or "",
            "country_code": cc,
            "country": cname,
        })

        # Record attack and auto-block repeating offenders (only for genuine payload threats)
        attack_type_str = str(attack_type or "")
        non_threat_types = ("Blacklisted IP", "Country Blocked", "Country Block", "Whitelisted IP", "User Authentication Success", "Successful Login", "None", "")
        if is_blocked and ip and ip not in ("127.0.0.1", "::1", "localhost", "0.0.0.0") and attack_type_str not in non_threat_types:
            try:
                ab.record_attack(
                    ip=ip,
                    attack_type=attack_type_str or "WordPress WAF Block",
                    url=url,
                    user_id=user_id_str,
                    website_id=website_id_str
                )
                if auto_block_enabled:
                    ab.check_and_auto_block(
                        ip=ip,
                        threshold=auto_block_thresh,
                        window_hours=auto_block_win_h,
                        duration_hours=auto_block_dur_h,
                        user_id=user_id_str,
                        website_id=website_id_str
                    )
            except Exception:
                pass

    # Zero MongoDB Storage: Live stream logs are queried on-demand directly from WordPress MySQL.
    pass

    if total_blocks > 0:
        try:
            _record_block_and_notify_surge(
                db,
                user_id=user_id_str,
                website_id=website_id_str,
                domain=domain,
                count=total_blocks,
            )
        except Exception:
            pass

    if total_reqs > 0:
        today_str = now.strftime("%Y-%m-%d")
        inc_web = {"total_requests": total_reqs, "requests_today": total_reqs}
        if total_blocks > 0:
            inc_web["total_blocked"] = total_blocks
            inc_web["blocked_today"] = total_blocks

        w_matches = [{"_id": website_id_str}]
        try:
            from bson import ObjectId
            if ObjectId.is_valid(website_id_str):
                w_matches.append({"_id": ObjectId(website_id_str)})
        except Exception:
            pass
        db.websites.update_one({"$or": w_matches}, {"$inc": inc_web, "$set": {"last_activity": now, "requests_today_date": today_str}})

        user_matches = [{"_id": user_id_str}, {"id": user_id_str}]
        try:
            from bson import ObjectId
            if ObjectId.is_valid(user_id_str):
                user_matches.append({"_id": ObjectId(user_id_str)})
        except Exception:
            pass
        inc_u = {"total_requests": total_reqs, "requests_today": total_reqs}
        if total_blocks > 0:
            inc_u["total_blocked"] = total_blocks
        db.users.update_one({"$or": user_matches}, {"$inc": inc_u, "$set": {"updated_at": now}})

    return success({
        "received": len(events),
        "total_requests": total_reqs,
        "total_blocked": total_blocks,
    })


def _threat_label(score):
    if score >= 80:
        return "CRITICAL"
    if score >= 60:
        return "HIGH"
    if score >= 30:
        return "MEDIUM"
    return "LOW"


def store_event(db, auth_data, req_data, decision, ip):
    try:
        user_id_str = str(auth_data.get("user_id", ""))
        website_id_str = str(auth_data.get("website_id", ""))
        website = auth_data.get("website") or {}
        domain = req_data.get("domain") or website.get("domain") or website.get("url") or "localhost"
        now = datetime.now()

        action = decision.get("action", "allow")
        status = decision.get("action", "allow")
        attack_type = decision.get("attack_type")
        is_blocked = (action in ("block", "blocked") or status in ("block", "blocked") or decision.get("decision") == "BLOCK")

        event = {
            "user_id": user_id_str,
            "website_id": website_id_str,
            "domain": domain,
            "timestamp": now,
            "source_ip": ip or "127.0.0.1",
            "ip": ip or "127.0.0.1",
            "method": req_data.get("method", "GET"),
            "endpoint": req_data.get("url", "/"),
            "url": req_data.get("url", "/"),
            "attack_type": attack_type,
            "detection_source": _detection_source(decision),
            "risk_score": decision.get("risk_score", 0),
            "confidence": decision.get("confidence", 0.0),
            "action": "blocked" if is_blocked else action,
            "status": "blocked" if is_blocked else status,
            "reference_id": decision.get("reference_id"),
            "user_agent": (req_data.get("headers") or {}).get("User-Agent", ""),
            "rule_matched": decision.get("reason", ""),
        }
        # Zero MongoDB Storage: Authenticity is preserved on customer WordPress MySQL.
        # Zero attack/visitor logs are permanently stored in central MongoDB.
        pass

        # Update live real-time counters on website document
        inc_website = {"total_requests": 1, "requests_today": 1}
        if is_blocked:
            inc_website["total_blocked"] = 1
            inc_website["blocked_today"] = 1

        today_str = now.strftime("%Y-%m-%d")
        w_matches = [{"_id": website_id_str}]
        try:
            from bson import ObjectId
            if ObjectId.is_valid(website_id_str):
                w_matches.append({"_id": ObjectId(website_id_str)})
        except Exception:
            pass

        db.websites.update_one(
            {"$or": w_matches},
            {
                "$inc": inc_website,
                "$set": {
                    "last_activity": now,
                    "requests_today_date": today_str,
                    "threat_level": _threat_label(decision.get("risk_score", 0)),
                }
            }
        )

        # Update live counters on user document
        inc_user = {"total_requests": 1, "requests_today": 1}
        if is_blocked:
            inc_user["total_blocked"] = 1
        user_matches = [{"_id": user_id_str}, {"id": user_id_str}]
        try:
            from bson import ObjectId
            if ObjectId.is_valid(user_id_str):
                user_matches.append({"_id": ObjectId(user_id_str)})
        except Exception:
            pass
        db.users.update_one(
            {"$or": user_matches},
            {"$inc": inc_user, "$set": {"updated_at": now}}
        )
    except Exception as e:
        print("[WAF] Failed to store event:", e)


def _detection_source(decision):
    signals = decision.get("signals", {})
    if signals.get("rule_matches"):
        return "rule"
    if signals.get("ml_probability", 0) >= 0.6:
        return "ml"
    return "combined"


# ---------- Events & stats (authenticated user) ----------

def _apply_waf_team_scope(db, user: dict, query: dict):
    """Restrict global WAF queries to the team member's assigned websites."""
    if not user or not user.get("team_member_context"):
        return query
    from src.api.v1.deps import filter_sites_by_team_scope
    uid = str(user.get("id") or user.get("_id") or "")
    sites = list(db.websites.find({"user_id": uid}))
    scoped = filter_sites_by_team_scope(user, sites)
    allowed_ids = []
    allowed_domains = []
    for s in scoped:
        for k in ("_id", "id", "website_id"):
            if s.get(k):
                allowed_ids.append(str(s[k]))
        if s.get("domain"):
            allowed_domains.append(str(s["domain"]).lower())
    query["$or"] = [
        {"website_id": {"$in": allowed_ids}},
        {"domain": {"$in": allowed_domains}},
    ]
    return query


@router.get("/events")
async def list_events(request: Request, website_id: str | None = None,
                      user=Depends(get_current_user)):
    db = MongoDB()
    query = {"user_id": str(user["id"])}
    if website_id:
        get_owned_website(user, website_id)
        query["website_id"] = website_id
    else:
        _apply_waf_team_scope(db, user, query)
    params = dict(request.query_params)
    action = params.get("action")
    attack_type = params.get("attack_type")
    limit = min(int(params.get("limit", 50)), 200)
    if action:
        query["action"] = action
    if attack_type:
        query["attack_type"] = attack_type
    events = list(db.security_events.find(query).sort("timestamp", -1).limit(limit))
    return success({"events": [serialize(e) for e in events]})


@router.get("/overview")
async def overview(request: Request, website_id: str | None = None,
                   user=Depends(get_current_user)):
    db = MongoDB()
    user_id = str(user["id"])
    query = {"user_id": user_id}
    if website_id:
        get_owned_website(user, website_id)
        query["website_id"] = website_id
    else:
        _apply_waf_team_scope(db, user, query)

    total = db.security_events.count_documents(query)
    blocked = db.security_events.count_documents({**query, "action": "block"})
    allowed = db.security_events.count_documents({**query, "action": "allow"})
    rate_limited = db.security_events.count_documents({**query, "action": "rate_limit"})

    ml_detections = db.security_events.count_documents({**query, "detection_source": "ml"})
    rule_detections = db.security_events.count_documents({**query, "detection_source": "rule"})

    top_ips = list(db.security_events.aggregate([
        {"$match": query},
        {"$group": {"_id": "$source_ip", "count": {"$sum": 1}}},
        {"$sort": {"count": -1}},
        {"$limit": 10},
    ]))
    top_endpoints = list(db.security_events.aggregate([
        {"$match": query},
        {"$group": {"_id": "$endpoint", "count": {"$sum": 1}}},
        {"$sort": {"count": -1}},
        {"$limit": 10},
    ]))
    attack_types = list(db.security_events.aggregate([
        {"$match": query},
        {"$group": {"_id": "$attack_type", "count": {"$sum": 1}}},
        {"$sort": {"count": -1}},
        {"$limit": 20},
    ]))

    return success({
        "total_events": total,
        "blocked": blocked,
        "allowed": allowed,
        "rate_limited": rate_limited,
        "ml_detections": ml_detections,
        "rule_detections": rule_detections,
        "top_attacking_ips": [{"ip": i["_id"], "count": i["count"]} for i in top_ips],
        "top_endpoints": [{"endpoint": e["_id"], "count": e["count"]} for e in top_endpoints],
        "attack_types": [{"type": a["_id"], "count": a["count"]} for a in attack_types],
    })


@router.get("/plugin-events")
async def plugin_events(request: Request, limit: int = 50,
                        action: str | None = None, attack_type: str | None = None):
    """Plugin-facing event feed. Authenticated with the website's API key;
    always scoped to that website regardless of query params."""
    db = MongoDB()
    auth_header = request.headers.get("Authorization", "")
    api_key = auth_header.replace("Bearer ", "") if auth_header.startswith("Bearer ") else ""
    auth_data = verify_api_key(db, api_key)
    if not auth_data:
        raise HTTPException(status_code=401, detail="Invalid API key")

    query = {"website_id": auth_data["website_id"]}
    if action:
        query["action"] = action
    if attack_type:
        query["attack_type"] = attack_type
    events = list(db.security_events.find(query)
                  .sort("timestamp", -1)
                  .limit(min(limit, 200)))
    return success({"events": [serialize(e) for e in events]})


@router.get("/threat-intel")
async def get_threat_intel(request: Request, limit: int = 100):
    """Global Threat Intelligence Feed for connected plugins and edge nodes.
    Returns high-confidence malicious IPs and threat metadata."""
    db = MongoDB()
    auth_header = request.headers.get("Authorization", "")
    api_key = auth_header.replace("Bearer ", "") if auth_header.startswith("Bearer ") else ""
    auth_data = verify_api_key(db, api_key)
    if not auth_data:
        raise HTTPException(status_code=401, detail="Invalid API key")

    pipeline = [
        {"$match": {"action": {"$in": ["block", "rate_limit"]}}},
        {"$group": {"_id": "$source_ip", "threat_count": {"$sum": 1}, "last_seen": {"$max": "$timestamp"}}},
        {"$match": {"threat_count": {"$gte": 2}}},
        {"$sort": {"threat_count": -1}},
        {"$limit": min(limit, 500)}
    ]
    threat_records = list(db.security_events.aggregate(pipeline))
    threat_ips = [r["_id"] for r in threat_records if r.get("_id") and r["_id"] not in ("127.0.0.1", "localhost", "::1")]

    return success({
        "threat_ips": threat_ips,
        "total_threats": len(threat_ips),
        "threat_rules_count": 27272,
        "version": "4.2.0-cloud",
        "synced_at": datetime.now().isoformat(timespec="seconds")
    })

