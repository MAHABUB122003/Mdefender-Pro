"""v1 API: WordPress site connection.



The WordPress plugin authenticates with its API key + a generated site token

and calls this endpoint to register/refresh its status. All data is stored

under the owning user's namespace - never trust the plugin's claims about

account ownership.



Endpoints:

  - POST /wordpress/connect   (plugin) register a WP site with connection token

  - POST /wordpress/heartbeat (plugin) periodic status + stats push

  - GET  /wordpress/site/{website_id}  (user) connection details + WP status

"""



import concurrent.futures

import hashlib

import json

import os

import re

import subprocess

import threading

import uuid

import zipfile

from datetime import datetime, timedelta

from pathlib import Path



import requests

from bson import ObjectId

from fastapi import APIRouter, Depends, HTTPException, Request

from fastapi.responses import FileResponse

from pydantic import BaseModel



from src.api.v1.deps import get_owned_website, get_licensed_website
from src.api.v1.waf_api import (
    find_user_website_exact,
    normalize_target_identity,
    provision_isolated_site_key,
    verify_api_key,
)

from src.auth.dependencies import get_current_user

from src.database.mongodb_connection import MongoDB

from src.services.notification_service import NotificationService

from src.utils.api_response import serialize, success



router = APIRouter(prefix="/wordpress", tags=["WordPress"])



PLUGIN_ZIP_PATH = Path(os.getenv(

    "WAF_PLUGIN_ZIP_PATH",

    str(Path(__file__).resolve().parents[3] / "downloads" / "mdefender-pro.zip"),

)).resolve()





def _plugin_info():

    if not PLUGIN_ZIP_PATH.is_file():

        return None

    info = {

        "filename": PLUGIN_ZIP_PATH.name,

        "size": PLUGIN_ZIP_PATH.stat().st_size,

        "modified": datetime.fromtimestamp(PLUGIN_ZIP_PATH.stat().st_mtime).isoformat(timespec="seconds"),

        "version": None,

        "files": 0,

    }

    try:

        with zipfile.ZipFile(PLUGIN_ZIP_PATH) as zf:

            names = zf.namelist()

            info["files"] = len(names)

            main = next((n for n in names if n.endswith("mdefender-pro.php") or n.endswith("waf-firewall.php")), None)

            if main:

                header = zf.read(main).decode("utf-8", errors="replace")[:2000]

                m = re.search(r"Version:\s*([0-9][^\s]*)", header)

                if m:

                    info["version"] = m.group(1)

    except Exception:

        pass

    return info





@router.get("/plugin/meta")

async def plugin_meta():

    info = _plugin_info()

    if not info:

        raise HTTPException(status_code=404, detail="Plugin package not built yet")

    return success(info)





@router.get("/download")

@router.get("/plugin")

@router.get("/plugin/download")

async def download_plugin():

    info = _plugin_info()

    if not info:

        raise HTTPException(status_code=404, detail="Plugin package not built yet")

    return FileResponse(

        PLUGIN_ZIP_PATH,

        media_type="application/zip",

        headers={"Content-Disposition": f'attachment; filename="{info["filename"]}"'},

    )





class ConnectRequest(BaseModel):

    api_key: str | None = None

    domain: str

    site_token: str | None = None

    plugin_version: str | None = None

    php_version: str | None = None

    wp_version: str | None = None

    site_url: str | None = None

    home_url: str | None = None

    plugins: list | None = None

    themes: list | None = None

    theme: str | None = None

    hardening: dict | None = None

    backups: list | None = None

    stats: dict | None = None





class HeartbeatRequest(BaseModel):

    api_key: str | None = None

    domain: str

    site_token: str | None = None

    plugin_version: str | None = None

    status: str = "online"

    stats: dict | None = None  # e.g. {requests_blocked, requests_allowed, last_scan, uptime}

    plugins: list | None = None

    themes: list | None = None

    theme: str | None = None

    hardening: dict | None = None

    backups: list | None = None

    posthack_status: dict | None = None

    recent_logs: list | None = None

    log_stats: dict | None = None

    command_results: list | None = None


class AgentDisconnectRequest(BaseModel):
    api_key: str | None = None
    domain: str | None = None
    website_id: str | None = None
    site_token: str | None = None





@router.post("/connect")
async def connect_wordpress(body: ConnectRequest, request: Request):
    db = MongoDB()
    auth_header = request.headers.get("Authorization", "")
    bearer_key = auth_header.replace("Bearer ", "") if auth_header.startswith("Bearer ") else ""
    api_key = (body.api_key or bearer_key or "").strip()

    if not api_key or len(api_key) < 16:
        raise HTTPException(status_code=401, detail="Valid MDefender Pro API Key is required (minimum 16 characters).")

    target_url = body.site_url or body.home_url or None
    auth_data = verify_api_key(db, api_key, body.domain, site_url=target_url)

    # Secondary lookup if site used a legacy site key or db.api_keys entry
    if not auth_data:
        raise HTTPException(status_code=401, detail="Invalid API key. Please check your Connect API Key from MDefender Pro dashboard.")

    website = auth_data["website"]
    user_doc = None
    try:
        uid = auth_data["user_id"]
        u_q = {"_id": ObjectId(uid)} if ObjectId.is_valid(str(uid)) else {"_id": str(uid)}
        user_doc = db.users.find_one(u_q, {"api_key": 1})
    except Exception:
        user_doc = None
    master_key = (user_doc or {}).get("api_key") or ""

    # Preserve/assign an isolated per-site API key (never store the account's Master Key across multiple sites)
    existing_site_key = website.get("api_key") or ""
    if not existing_site_key or (master_key and existing_site_key == master_key):
        site_api_key = provision_isolated_site_key(db, auth_data["user_id"], auth_data["website_id"])
    else:
        site_api_key = existing_site_key

    site_token = _generate_site_token()
    now = datetime.now()

    host, canonical_domain, norm_url = normalize_target_identity(body.domain, target_url)
    clean_target_url = target_url or norm_url

    import math
    from src.services.subscription_service import SubscriptionService
    from src.services.license_slot_service import LicenseSlotService
    from src.services.plan_service import PlanService
    user_eff_plan = SubscriptionService(db).effective_plan(auth_data["user_id"])
    is_user_pro = user_eff_plan in ("pro", "enterprise", "premium", "ultra", "go")

    slot_service = LicenseSlotService(db)
    is_site_licensed, license_reason = slot_service.verify_edge_license(
        website_id=str(auth_data["website_id"]),
        domain=body.domain,
        user_id=str(auth_data["user_id"])
    )

    # Auto-claim an available slot if user holds available purchased licenses
    if not is_site_licensed:
        auto_ok, _ = slot_service.assign_slot(auth_data["user_id"], str(auth_data["website_id"]))
        if auto_ok:
            is_site_licensed = True

    user_doc = slot_service._get_user_doc(auth_data["user_id"]) or {}
    user_lic = slot_service.resolve_user_license_state(user_doc)
    dyn_trial = 14
    try:
        dyn_trial = int(PlanService(db).get_dynamic_pricing_config().get("trial_days") or 14)
    except Exception:
        pass
    user_trial_ends = user_doc.get("trial_ends_at") or (now + timedelta(days=dyn_trial))

    trial_starts_at = website.get("trial_starts_at") or user_doc.get("created_at") or now
    trial_ends_at = website.get("trial_ends_at") or user_trial_ends

    days_remaining = int(user_lic.get("trial_days_remaining", 0)) if not is_user_pro else 0

    if is_site_licensed:
        current_sub_status = "pro" if is_user_pro else "trial_active"
        trial_days_remaining_val = 0 if is_user_pro else days_remaining
        site_active_status = "active"
    elif is_user_pro:
        # User is Pro but has consumed all purchased slots -> Unlicensed
        current_sub_status = "unlicensed"
        trial_days_remaining_val = 0
        site_active_status = "paused"
    elif days_remaining > 0:
        current_sub_status = "trial_active"
        trial_days_remaining_val = days_remaining
        site_active_status = "active"
    else:
        current_sub_status = "unlicensed"
        trial_days_remaining_val = 0
        site_active_status = "paused"

    update_fields = {
        "status": site_active_status,
        "is_licensed": is_site_licensed,
        "license_status": current_sub_status,
        "is_protected": is_site_licensed,
        "user_id": str(auth_data["user_id"]),
        "platform": "wordpress",
        "verified": True,
        "api_key": site_api_key,
        "site_token": site_token,
        "url": clean_target_url,
        "subscription_status": current_sub_status,
        "trial_starts_at": trial_starts_at,
        "trial_ends_at": trial_ends_at,
        "trial_days_remaining": trial_days_remaining_val,
        "wordpress_connection": {
            "connected": True,
            "connected_at": now,
            "site_token": _hash_token(site_token),
            "raw_site_token": site_token,
            "api_key": site_api_key,
            "site_url": clean_target_url,
            "plugin_version": body.plugin_version,
            "php_version": body.php_version,
            "wp_version": body.wp_version,
        },
        "updated_at": now,
    }

    

    if body.plugins is not None:

        update_fields["plugins"] = body.plugins

    if body.themes is not None:

        update_fields["themes"] = body.themes

    if body.theme is not None:

        update_fields["theme"] = body.theme

    if body.hardening is not None:

        update_fields["hardening"] = body.hardening

        for hk, hv in body.hardening.items():

            if hk in ("disable_xmlrpc", "block_uploads_php", "disable_file_editing", "hide_wp_version", "prevent_user_enumeration", "security_headers", "file_permissions_check", "login_two_factor", "disable_directory_listing"):

                update_fields[hk] = bool(hv)

    if body.backups is not None:

        update_fields["backups"] = body.backups



    if body.stats:

        today_str = datetime.now().strftime("%Y-%m-%d")

        b_cnt = int(body.stats.get("requests_blocked", 0) or 0)

        a_cnt = int(body.stats.get("requests_allowed", 0) or 0)

        tot_cnt = b_cnt + a_cnt

        update_fields["total_requests"] = tot_cnt

        update_fields["total_blocked"] = b_cnt

        update_fields["requests_today"] = tot_cnt

        update_fields["blocked_today"] = b_cnt

        update_fields["requests_today_date"] = today_str

        update_fields["last_activity"] = now



    if not website.get("verified") or website.get("domain") in ("localhost", "127.0.0.1", "", None):
        update_fields["domain"] = canonical_domain or body.domain



    w_cond = {"$or": [{"_id": auth_data["website_id"]}]}

    if ObjectId.is_valid(str(auth_data["website_id"])):

        w_cond["$or"].append({"_id": ObjectId(str(auth_data["website_id"]))})



    try:

        db.websites.update_one(

            w_cond,

            {"$set": update_fields},

        )

    except Exception as e:
        if "11000" in str(e) or "duplicate key" in str(e).lower():
            # Gracefully handle duplicate domain/url index during local fleet pairing
            update_fields.pop("domain", None)
            update_fields.pop("url", None)
            db.websites.update_one(
                w_cond,
                {"$set": update_fields},
            )
        else:
            raise



    wp_site_cond = {"$or": [{"website_id": str(auth_data["website_id"])}]}

    if ObjectId.is_valid(str(auth_data["website_id"])):

        wp_site_cond["$or"].append({"website_id": ObjectId(str(auth_data["website_id"]))})



    db.wordpress_sites.update_one(

        wp_site_cond,

        {"$set": {

            "website_id": auth_data["website_id"],

            "user_id": auth_data["user_id"],

            "domain": canonical_domain or body.domain,
            "url": clean_target_url,
            "api_key": site_api_key,

            "site_token": site_token,

            "connected": True,

            "connected_at": now,

            "last_heartbeat": now,

            "plugin_version": body.plugin_version,

            "php_version": body.php_version,

            "wp_version": body.wp_version,

            "status": "online",

        }},

        upsert=True,

    )

    # Immediately push current blacklist, country blocks & rules upon connection

    try:

        push_instant_sync_to_wordpress(user_id=auth_data["user_id"], website_id=auth_data["website_id"])

    except Exception:

        pass

    # Dispatch Website Connected notification & email to registered user
    try:
        conn_domain = (body.domain or website.get("domain") or clean_target_url or "").strip()
        NotificationService(db).notify(
            auth_data["user_id"],
            title=f"Website Connected: {conn_domain}",
            message=f"Your WordPress site {conn_domain} is now connected and actively protected by MDefender Pro.",
            category="website_connected",
            website_id=str(auth_data["website_id"]),
            data={
                "website_domain": conn_domain,
                "domain": conn_domain,
                "waf_mode": website.get("waf_mode", "protect"),
                "wp_version": body.wp_version,
                "php_version": body.php_version,
            },
        )
    except Exception:
        pass



    return success({
        "site_token": site_token,
        "site_api_key": site_api_key,
        "website_id": auth_data["website_id"],
        "mode": website.get("waf_mode", "protect"),
        "subscription_status": current_sub_status,
        "trial_days_remaining": trial_days_remaining_val,
        "trial_days": trial_days_remaining_val,
        "total_trial_days": dyn_trial,
        "message": "WordPress site connected",
    })





@router.post("/heartbeat")
async def heartbeat(body: HeartbeatRequest, request: Request):
    db = MongoDB()
    auth_header = request.headers.get("Authorization", "")
    bearer_key = auth_header.replace("Bearer ", "") if auth_header.startswith("Bearer ") else ""
    api_key = (body.api_key or bearer_key or "").strip()

    if not api_key or len(api_key) < 16:
        raise HTTPException(status_code=401, detail="Valid MDefender Pro API Key is required (minimum 16 characters).")

    auth_data = verify_api_key(db, api_key, body.domain)
    if not auth_data:
        raise HTTPException(status_code=401, detail="Invalid API key. Please check your Connect API Key from MDefender Pro dashboard.")



    website = auth_data.get("website") or {}
    website_id = auth_data.get("website_id")
    user_id = auth_data.get("user_id")

    # Strict License Slot Gate: Unlicensed sites must never receive active WAF rules or scan commands
    from src.services.license_slot_service import LicenseSlotService
    slot_service = LicenseSlotService(db)
    is_site_licensed, lic_reason = slot_service.verify_edge_license(
        website_id=str(website_id),
        domain=body.domain,
        user_id=str(user_id)
    )

    if not is_site_licensed:
        # Update heartbeat timestamp only, but return disabled protection state
        now_ts = datetime.now()
        db.wordpress_sites.update_one(
            {"website_id": website_id},
            {"$set": {"last_heartbeat": now_ts, "status": "unlicensed", "license_status": "unlicensed"}},
            upsert=True
        )
        w_uid = ObjectId(str(website_id)) if ObjectId.is_valid(str(website_id)) else str(website_id)
        db.websites.update_one(
            {"_id": w_uid},
            {"$set": {
                "last_heartbeat": now_ts,
                "is_licensed": False,
                "license_status": "unlicensed",
                "is_protected": False,
                "status": "paused"
            }}
        )
        return {
            "status": "unlicensed",
            "license_status": "unlicensed",
            "is_licensed": False,
            "message": "This website is not covered by an active license slot. Security protection is paused.",
            "data": {
                "status": "unlicensed",
                "config": {"waf_mode": "disabled", "learning_mode": False},
                "command": None,
                "blacklist": [],
                "whitelist": [],
                "blocked_countries": [],
                "user_rules": []
            },
            "blacklist": [],
            "whitelist": [],
            "blocked_countries": [],
            "user_rules": [],
            "config": {"waf_mode": "disabled"},
            "command": None
        }

    updates = {
        "status": body.status,
        "last_heartbeat": datetime.now(),
    }
    site_updates = {"last_activity": datetime.now()}

    if body.plugins is not None:
        updates["plugins"] = body.plugins
        site_updates["plugins"] = body.plugins

    if body.themes is not None:
        updates["themes"] = body.themes
        site_updates["themes"] = body.themes

    if body.theme is not None:
        updates["theme"] = body.theme
        site_updates["theme"] = body.theme

    if body.hardening is not None:
        updates["hardening"] = body.hardening
        site_updates["hardening"] = body.hardening
        for hk, hv in body.hardening.items():
            if hk in ("disable_xmlrpc", "block_uploads_php", "disable_file_editing", "hide_wp_version", "prevent_user_enumeration", "security_headers", "file_permissions_check", "login_two_factor", "disable_directory_listing", "hide_login_url", "admin_ip_whitelist_enabled"):
                site_updates[hk] = bool(hv)
            elif hk in ("custom_login_slug", "login_redirect_type"):
                site_updates[hk] = str(hv or "")
            elif hk == "admin_ip_whitelist":
                site_updates[hk] = [str(x).strip() for x in hv if str(x).strip()] if isinstance(hv, list) else []

    if body.backups is not None:
        updates["backups"] = body.backups
        site_updates["backups"] = body.backups

    if body.plugin_version:
        updates["plugin_version"] = body.plugin_version

    if body.posthack_status is not None and isinstance(body.posthack_status, dict):
        updates["last_posthack_status"] = body.posthack_status
        site_updates["last_posthack_status"] = body.posthack_status

    # Ephemeral Real-Time Log Stream Buffer (Single bounded doc per site - zero MongoDB bloat)
    if body.recent_logs is not None or body.log_stats is not None:
        try:
            ls = body.log_stats if isinstance(body.log_stats, dict) else {}
            rlogs = body.recent_logs if isinstance(body.recent_logs, list) else []
            bounded_events = []
            for idx, rl in enumerate(rlogs[:50]):
                if not isinstance(rl, dict):
                    continue
                status_raw = str(rl.get("status") or "").strip().lower()
                is_blk = status_raw in ("block", "blocked", "threat", "mitigated", "denied", "drop", "403") or int(rl.get("status_code") or 200) == 403
                bounded_events.append({
                    "id": str(rl.get("id") or f"hb_{idx}"),
                    "ip": str(rl.get("ip") or ""),
                    "url": str(rl.get("url") or "/"),
                    "domain": body.domain,
                    "website_id": str(website_id),
                    "attack_type": str(rl.get("attack_type") or ("Blocked Threat" if is_blk else "Clean Traffic")),
                    "status": "blocked" if is_blk else "allowed",
                    "action": "block" if is_blk else "allow",
                    "response_code": int(rl.get("status_code") or (403 if is_blk else 200)),
                    "timestamp": str(rl.get("created_at") or datetime.now().strftime("%Y-%m-%d %H:%M:%S")),
                    "confidence": float(rl.get("confidence") or (0.95 if is_blk else 0.05)),
                    "method": str(rl.get("method") or "GET"),
                    "user_agent": str(rl.get("user_agent") or ""),
                    "rule_matched": str(rl.get("rule_matched") or ""),
                    "country_code": str(rl.get("country_code") or ""),
                })

            live_doc_set = {
                "website_id": str(website_id),
                "user_id": str(user_id or ""),
                "domain": body.domain,
                "events": bounded_events,
                "total": int(ls.get("total") or len(bounded_events)),
                "retained_total": int(ls.get("retained_total") or ls.get("total") or len(bounded_events)),
                "lifetime_total": ls.get("lifetime_total"),
                "lifetime_blocked": ls.get("lifetime_blocked"),
                "lifetime_allowed": ls.get("lifetime_allowed"),
                "total_blocked": ls.get("total_blocked"),
                "total_allowed": ls.get("total_allowed"),
                "unique_ips": ls.get("unique_ips"),
                "updated_at": datetime.now(),
            }
            db.live_site_events.update_one(
                {"website_id": str(website_id)},
                {"$set": live_doc_set},
                upsert=True,
            )
            if ls.get("lifetime_total") is not None:
                site_updates["total_requests"] = max(int(website.get("total_requests") or 0), int(ls.get("lifetime_total") or 0))
            if ls.get("lifetime_blocked") is not None:
                site_updates["total_blocked"] = max(int(website.get("total_blocked") or 0), int(ls.get("lifetime_blocked") or 0))
        except Exception:
            pass

    if body.command_results and isinstance(body.command_results, list):
        for cres in body.command_results:
            if not isinstance(cres, dict):
                continue
            cid = str(cres.get("id") or "").strip()
            if not cid:
                continue
            try:
                q_cond = {"_id": ObjectId(cid)} if ObjectId.is_valid(cid) else {"_id": cid}
                db.wp_command_queue.update_one(
                    q_cond,
                    {"$set": {
                        "status": "completed" if cres.get("success") else "failed",
                        "message": str(cres.get("message") or ""),
                        "result": cres.get("result") if isinstance(cres.get("result"), dict) else {},
                        "completed_at": datetime.now(),
                    }}
                )
            except Exception:
                pass

    if body.stats:
        updates["last_stats"] = body.stats
        today_str = datetime.now().strftime("%Y-%m-%d")
        now_dt = datetime.now()
        
        req_blocked = int(body.stats.get("requests_blocked", 0) or 0)
        req_allowed = int(body.stats.get("requests_allowed", 0) or 0)
        total_site_reqs = req_blocked + req_allowed

        # Check if date changed for today's counter reset
        last_date = website.get("requests_today_date", "")
        site_prev_today = 0 if last_date != today_str else website.get("requests_today", 0)
        site_prev_blocked_today = 0 if last_date != today_str else website.get("blocked_today", 0)

        # Delta computation
        old_lifetime_reqs = website.get("total_requests", 0)
        old_lifetime_blocked = website.get("total_blocked", 0)
        new_lifetime_reqs = max(total_site_reqs, old_lifetime_reqs)
        new_lifetime_blocked = max(req_blocked, old_lifetime_blocked)
        
        delta_reqs = max(0, new_lifetime_reqs - old_lifetime_reqs)
        delta_blocked = max(0, new_lifetime_blocked - old_lifetime_blocked)

        new_today_reqs = site_prev_today + delta_reqs
        new_today_blocked = site_prev_blocked_today + delta_blocked

        site_updates.update({
            "total_requests": new_lifetime_reqs,
            "total_blocked": new_lifetime_blocked,
            "requests_today": new_today_reqs,
            "blocked_today": new_today_blocked,
            "requests_today_date": today_str,
            "last_activity": now_dt,
        })

        if delta_reqs > 0 or delta_blocked > 0:
            try:
                u_id = auth_data.get("user_id")
                u_matches = [{"_id": u_id}, {"id": u_id}]
                if ObjectId.is_valid(str(u_id)):
                    u_matches.append({"_id": ObjectId(str(u_id))})
                
                db.users.update_one(
                    {"$or": u_matches},
                    {
                        "$inc": {
                            "total_requests": delta_reqs,
                            "total_blocked": delta_blocked,
                            "requests_today": delta_reqs,
                            "blocked_today": delta_blocked,
                        },
                        "$set": {
                            "requests_today_date": today_str,
                            "updated_at": now_dt,
                        }
                    }
                )
            except Exception:
                pass

    w_cond = {"$or": [{"_id": website_id}]}
    if ObjectId.is_valid(str(website_id)):
        w_cond["$or"].append({"_id": ObjectId(str(website_id))})

    wp_site_cond = {"$or": [{"website_id": str(auth_data["website_id"])}]}
    if ObjectId.is_valid(str(auth_data["website_id"])):
        wp_site_cond["$or"].append({"website_id": ObjectId(str(auth_data["website_id"]))})

    db.websites.update_one(
        w_cond,
        {"$set": site_updates},
    )

    wp_set_on_insert = {
        "website_id": str(auth_data["website_id"]),
        "user_id": user_id,
        "domain": body.domain,
        "connected": True,
        "connected_at": datetime.now(),
    }
    db.wordpress_sites.update_one(
        wp_site_cond,
        {
            "$set": updates,
            "$setOnInsert": wp_set_on_insert,
        },
        upsert=True
    )



    # Check for queued scan command

    queued_scan = db.malware_scans.find_one({

        "website_id": auth_data["website_id"],

        "status": "queued"

    })

    command = None

    if queued_scan:

        command = {

            "type": "scan",

            "scan_id": queued_scan["_id"],

            "scan_type": queued_scan.get("scan_type", "file")

        }



    from src.security.attack_blocker import AttackBlocker

    u_cfg = AttackBlocker(db).get_user_settings(auth_data.get("user_id"))



    # Fetch configuration settings

    config = {

        "waf_mode": website.get("waf_mode", "protect"),

        "learning_mode": website.get("learning_mode", False),

        "confidence_threshold": float(website.get("confidence_threshold") or 0.7),

        "disable_xmlrpc": bool(website.get("disable_xmlrpc", True)),

        "block_uploads_php": bool(website.get("block_uploads_php", True)),

        "disable_directory_listing": bool(website.get("disable_directory_listing", True)),

        "prevent_user_enumeration": bool(website.get("prevent_user_enumeration", True)),

        "disable_file_editing": bool(website.get("disable_file_editing", True)),

        "hide_wp_version": bool(website.get("hide_wp_version", True)),

        "security_headers": bool(website.get("security_headers", True)),

        "file_permissions_check": bool(website.get("file_permissions_check", True)),

        "login_two_factor": bool(website.get("login_two_factor", website.get("two_factor_enabled", False))),
        "two_factor_enabled": bool(website.get("two_factor_enabled", website.get("login_two_factor", False))),
        "two_factor_secret": str(website.get("two_factor_secret") or u_cfg.get("two_factor_secret") or ""),
        "two_factor_recovery_codes": website.get("two_factor_recovery_codes") or u_cfg.get("two_factor_recovery_codes") or [],

        "rate_limit": int(website.get("rate_limit_per_minute") or u_cfg.get("rate_limit_per_minute", 120)),

        "auto_block_enabled": bool(website.get("auto_block_enabled", u_cfg.get("auto_block_enabled", True))),

        "auto_block_threshold": u_cfg.get("auto_block_threshold", 10),

        "auto_block_window": u_cfg.get("auto_block_window_hours", 24) * 3600,

        "auto_block_duration": (u_cfg.get("auto_block_duration_hours", 24) or 24) * 3600,

        "ddos_enabled": u_cfg.get("ddos_mitigation_enabled", True),

        "under_attack_mode": bool(website.get("under_attack_mode", False)),

        "hold_press_enabled": bool(website.get("hold_press_enabled", u_cfg.get("hold_press_enabled", False))),

        "hold_press_duration_ms": int(website.get("hold_press_duration_ms") or u_cfg.get("hold_press_duration_ms", 2000)),

        "turnstile_enabled": bool(website.get("turnstile_enabled", u_cfg.get("turnstile_enabled", False))),

        "turnstile_mode": str(website.get("turnstile_mode") or u_cfg.get("turnstile_mode", "site_wide")),

        "turnstile_theme": str(website.get("turnstile_theme") or u_cfg.get("turnstile_theme", "auto")),

        "bot_challenge_mode": str(website.get("bot_challenge_mode") or "hold_press"),

    }



    # Fetch active blacklisted IPs for local firewall cache (scoped to user)

    user_id = str(auth_data.get("user_id") or "")

    user_doc = None

    # ObjectId imported at module top

    if user_id:

        u_find = [{"_id": user_id}, {"id": user_id}]

        if ObjectId.is_valid(user_id):

            u_find.append({"_id": ObjectId(user_id)})

        user_doc = db.users.find_one({"$or": u_find})

    user_email = user_doc.get("email", "") if user_doc else ""



    now = datetime.now()

    user_or_conditions = [

        {"added_by_user_id": user_id},

        {"user_id": user_id},

        {"added_by_user_id": {"$exists": False}},

        {"added_by_user_id": None},

        {"is_global": True},

    ]

    if user_email:

        user_or_conditions.append({"added_by": user_email})

    if ObjectId.is_valid(user_id):

        user_or_conditions.append({"added_by_user_id": ObjectId(user_id)})

        user_or_conditions.append({"user_id": ObjectId(user_id)})



    # Build strict scoped query (never full-collection scan across all tenants)
    _scope_conds = [{"is_global": True}]
    if user_id:
        _u_str = str(user_id)
        _scope_conds.extend([{"user_id": _u_str}, {"added_by_user_id": _u_str}])
        if ObjectId.is_valid(_u_str):
            _scope_conds.extend([{"user_id": ObjectId(_u_str)}, {"added_by_user_id": ObjectId(_u_str)}])
    if user_email:
        _scope_conds.append({"added_by": user_email})
    _tenant_query = {"$or": _scope_conds}

    raw_blacklist = []
    for item in db.blacklist.find(_tenant_query):
        ip_val = (item.get("ip") or "").strip()
        if not ip_val:
            continue
        exp = item.get("expires_at")
        if exp:
            if isinstance(exp, str):
                try:
                    exp = datetime.fromisoformat(exp.replace("Z", "+00:00"))
                except Exception:
                    try:
                        exp = datetime.strptime(exp, "%Y-%m-%d %H:%M:%S")
                    except Exception:
                        exp = None
            if isinstance(exp, datetime) and exp <= now:
                continue
        raw_blacklist.append(ip_val)
    blacklist = list(set(raw_blacklist))

    # Fetch active whitelisted IPs (scoped to user or is_global)
    raw_whitelist = []
    for item in db.whitelist.find(_tenant_query):
        ip_val = (item.get("ip") or "").strip()
        if ip_val:
            raw_whitelist.append(ip_val)
    whitelist = list(set(raw_whitelist))

    # Fetch active country blocks (strictly scoped to user or is_global)
    country_set = set()
    for item in db.country_blocks.find(_tenant_query):
        c_code = (item.get("country_code") or "").strip().upper()
        if c_code and len(c_code) == 2:
            country_set.add(c_code)

    # Merge website-specific blocked countries

    for site_cc in website.get("blocked_countries", []):

        if site_cc and len(str(site_cc).strip()) == 2:

            country_set.add(str(site_cc).strip().upper())

    blocked_countries = list(country_set)



    # Fetch custom firewall rules (scoped to user)

    rules_query = [{"user_id": user_id}]

    if ObjectId.is_valid(user_id):

        rules_query.append({"user_id": ObjectId(user_id)})

    rules_cursor = db.user_rules.find({"$or": rules_query})

    user_rules = []

    for r in rules_cursor:

        user_rules.append({

            "id": str(r.get("_id", "")),

            "name": r.get("name", ""),

            "pattern": r.get("pattern", ""),

            "action": r.get("action", "block"),

            "severity": r.get("severity", "high"),

            "enabled": bool(r.get("enabled", True)),

        })



    pending_commands = []
    try:
        q_cursor = list(
            db.wp_command_queue.find(
                {"website_id": str(website_id), "status": {"$in": ["pending", "dispatched"]}}
            ).sort("created_at", 1).limit(10)
        )
        for qd in q_cursor:
            qid = str(qd.get("_id", ""))
            pending_commands.append({
                "id": qid,
                "action": qd.get("action", ""),
                "payload": qd.get("payload") or {},
            })
            db.wp_command_queue.update_one(
                {"_id": qd["_id"]},
                {"$set": {"status": "dispatched", "dispatched_at": datetime.now()}},
            )
    except Exception:
        pending_commands = []

    resp = {

        "status": "ok",

        "config": config,

        "command": command,

        "commands": pending_commands,

        "blacklist": blacklist,

        "whitelist": whitelist,

        "blocked_countries": blocked_countries,

        "user_rules": user_rules,

    }

    return {

        "status": "success",

        "data": resp,

        "blacklist": blacklist,

        "whitelist": whitelist,

        "blocked_countries": blocked_countries,

        "user_rules": user_rules,

        "config": config,

        "command": command,

        "commands": pending_commands,

    }





def push_instant_sync_to_wordpress(user_id=None, website_id=None, wait=False):

    """Background fire-and-forget (or synchronous when wait=True) sync notification with full payload to all connected WordPress sites."""

    import threading

    import requests



    def _do_sync():

        try:

            db = MongoDB()

            # ObjectId imported at module top

            u_str = str(user_id) if user_id else ""

            

            # Fetch active user doc for fallback keys & email

            user_doc = None

            if u_str:

                u_find = [{"_id": u_str}, {"id": u_str}]

                if ObjectId.is_valid(u_str):

                    u_find.append({"_id": ObjectId(u_str)})

                user_doc = db.users.find_one({"$or": u_find})

            user_email = user_doc.get("email", "") if user_doc else ""

            user_master_key = user_doc.get("api_key", "") if user_doc else ""



            # Build fresh active Blacklist with robust date parsing

            now = datetime.now()
            _push_scope = [{"is_global": True}]
            if u_str:
                _push_scope.extend([{"user_id": u_str}, {"added_by_user_id": u_str}])
                if ObjectId.is_valid(u_str):
                    _push_scope.extend([{"user_id": ObjectId(u_str)}, {"added_by_user_id": ObjectId(u_str)}])
            if user_email:
                _push_scope.append({"added_by": user_email})
            _push_query = {"$or": _push_scope}

            raw_bl = []
            for item in db.blacklist.find(_push_query):
                ip_val = (item.get("ip") or "").strip()
                if not ip_val or ip_val in ("127.0.0.1", "::1", "0.0.0.0", "localhost"):
                    continue
                exp = item.get("expires_at")
                if exp:
                    if isinstance(exp, str):
                        try:
                            exp = datetime.fromisoformat(exp.replace("Z", "+00:00"))
                        except Exception:
                            try:
                                exp = datetime.strptime(exp, "%Y-%m-%d %H:%M:%S")
                            except Exception:
                                exp = None
                    if isinstance(exp, datetime) and exp <= now:
                        continue
                raw_bl.append(ip_val)
            blacklist = list(set(raw_bl))

            # Build fresh active Whitelist
            raw_wl = []
            for item in db.whitelist.find(_push_query):
                ip_val = (item.get("ip") or "").strip()
                if ip_val:
                    raw_wl.append(ip_val)
            whitelist = list(set(raw_wl))

            # Build fresh Country Blocks
            country_set = set()
            for item in db.country_blocks.find(_push_query):
                c_code = (item.get("country_code") or "").strip().upper()
                if c_code and len(c_code) == 2:
                    country_set.add(c_code)
            blocked_countries = list(country_set)



            # Build custom rules

            r_query = [{"user_id": u_str}] if u_str else []

            if ObjectId.is_valid(u_str):

                r_query.append({"user_id": ObjectId(u_str)})

            user_rules = []

            if r_query:

                for r in db.user_rules.find({"$or": r_query}):

                    user_rules.append({

                        "id": str(r.get("_id", "")),

                        "name": r.get("name", ""),

                        "pattern": r.get("pattern", ""),

                        "action": r.get("action", "block"),

                        "severity": r.get("severity", "high"),

                        "enabled": bool(r.get("enabled", True)),

                    })

            # Merge Active Zero-Day Virtual Patches fleet-wide
            try:
                for vp in db.virtual_patches.find({"is_active": True}):
                    user_rules.append({
                        "id": f"vp_{str(vp.get('_id', ''))}",
                        "name": f"[{vp.get('cve_id', 'HOT-PATCH')}] {vp.get('name', 'Virtual Patch')}",
                        "pattern": vp.get("pattern", ""),
                        "action": vp.get("action", "block"),
                        "severity": vp.get("severity", "critical"),
                        "enabled": True,
                        "is_virtual_patch": True
                    })
            except Exception:
                pass

            # Build URL Whitelists (global + tenant)
            url_whitelists = []
            try:
                wl_query = [{"scope": "global"}]
                if u_str:
                    wl_query.append({"user_id": u_str})
                    if ObjectId.is_valid(u_str):
                        wl_query.append({"user_id": ObjectId(u_str)})
                for wl in db.whitelist_rules.find({"is_active": True, "$or": wl_query}):
                    p = (wl.get("url_pattern") or "").strip()
                    if p and p not in url_whitelists:
                        url_whitelists.append(p)
            except Exception:
                pass



            query = {}

            if u_str:

                conds = [{"user_id": u_str}, {"added_by_user_id": u_str}, {"created_by": u_str}]

                if ObjectId.is_valid(u_str):

                    conds.append({"user_id": ObjectId(u_str)})

                query["$or"] = conds

            if website_id:

                w_id_str = str(website_id)

                w_cond = [{"_id": w_id_str}, {"id": w_id_str}, {"domain": w_id_str}, {"website_id": w_id_str}]

                # ObjectId imported at module top

                if ObjectId.is_valid(w_id_str):

                    w_cond.append({"_id": ObjectId(w_id_str)})

                if "$or" in query:

                    query = {"$and": [{"$or": query["$or"]}, {"$or": w_cond}]}

                else:

                    query["$or"] = w_cond



            w_sites = list(db.websites.find(query if query else {}))

            if not w_sites and website_id and u_str:
                w_id_str = str(website_id)
                w_fallback = [{"_id": w_id_str}, {"id": w_id_str}, {"domain": w_id_str}, {"website_id": w_id_str}]
                if ObjectId.is_valid(w_id_str):
                    w_fallback.append({"_id": ObjectId(w_id_str)})
                w_sites = list(db.websites.find({
                    "$and": [
                        {"$or": w_cond if w_cond else [{"user_id": u_str}]},
                        {"$or": w_fallback}
                    ]
                }))

            if not w_sites and user_email and u_str:
                w_sites = list(db.websites.find({
                    "$and": [
                        {"$or": w_cond if w_cond else [{"user_id": u_str}]},
                        {"$or": [{"owner_email": user_email}, {"email": user_email}]}
                    ]
                }))

            wp_sites = list(db.wordpress_sites.find(query if query else {}))

            # Target URLs list: (url, api_key, site_token)
            targets = []
            for ws in w_sites:
                domain = (ws.get("domain") or "").strip().rstrip("/")
                raw_url = (ws.get("url") or "").strip().rstrip("/")
                k = ws.get("api_key") or user_master_key or ""
                tok = ws.get("site_token") or (ws.get("wordpress_connection") or {}).get("raw_site_token") or ""
                
                if raw_url:
                    if not raw_url.startswith("http://") and not raw_url.startswith("https://"):
                        raw_url = f"https://{raw_url}"
                    targets.append((raw_url, k, tok))
                    if raw_url.startswith("https://"):
                        targets.append((raw_url.replace("https://", "http://", 1), k, tok))
                    elif raw_url.startswith("http://"):
                        targets.append((raw_url.replace("http://", "https://", 1), k, tok))
                elif domain:
                    targets.append((f"https://{domain}", k, tok))
                    targets.append((f"http://{domain}", k, tok))



            for wp in wp_sites:

                domain = (wp.get("domain") or "").strip().rstrip("/")

                if domain:

                    ws_match = db.websites.find_one({"_id": wp.get("website_id")}) or db.websites.find_one({"domain": domain})

                    k = wp.get("api_key") or (ws_match.get("api_key") if ws_match else "") or user_master_key or ""

                    tok = wp.get("site_token") or ""

                    targets.append((f"https://{domain}", k, tok))

                    targets.append((f"http://{domain}", k, tok))





            # Deduplicate targets by normalized URL

            seen = set()

            unique_targets = []

            for u, k, tok in targets:
                clean_u = u.rstrip("/")
                if clean_u and not clean_u.startswith("http://") and not clean_u.startswith("https://"):
                    clean_u = f"https://{clean_u}"
                if clean_u and clean_u not in seen:
                    seen.add(clean_u)
                    unique_targets.append((clean_u, k, tok))



            from src.security.attack_blocker import AttackBlocker

            u_cfg = AttackBlocker(db).get_user_settings(u_str)
            user_sec_doc = db.user_security_config.find_one({"user_id": u_str}) or {}



            if website_id:
                matched_ws = [ws for ws in w_sites if str(ws.get("_id")) == str(website_id) or str(ws.get("id")) == str(website_id) or ws.get("domain") == str(website_id)]
                ref_ws = matched_ws[0] if matched_ws else (w_sites[0] if w_sites else (ws_match or {}))
            else:
                ref_ws = w_sites[0] if w_sites else (ws_match or {})

            # Strict License Slot Gate: Check whether this tenant / website is actively licensed
            from src.services.license_slot_service import LicenseSlotService, _invalidate_cache
            target_wid = str(ref_ws.get("_id") or ref_ws.get("id") or website_id or "")
            target_domain = ref_ws.get("domain", "")
            _invalidate_cache(user_id=u_str, website_id=target_wid)
            slot_service = LicenseSlotService(db)
            is_site_licensed, lic_reason = slot_service.verify_edge_license(
                website_id=target_wid,
                domain=target_domain,
                user_id=u_str
            )

            if not is_site_licensed:
                sub_status = "trial_expired" if ("trial" in (lic_reason or "").lower()) else "unlicensed"
                sync_payload = {
                    "status": "unlicensed",
                    "license_status": sub_status,
                    "is_licensed": False,
                    "blacklist": [],
                    "whitelist": whitelist,
                    "blocked_countries": [],
                    "user_rules": [],
                    "url_whitelists": url_whitelists,
                    "config": {
                        "waf_mode": "disabled",
                        "learning_mode": False,
                        "is_licensed": False,
                        "protection_enabled": False,
                        "subscription_status": sub_status,
                        "license_status": sub_status,
                        "under_attack_mode": False,
                        "turnstile_enabled": False,
                        "auto_block_enabled": False,
                        "ddos_enabled": False,
                        "hold_press_enabled": False,
                        "rate_limit": 1000,
                    },
                    "synced_at": datetime.now().isoformat(),
                }
                fast_cache_json = {
                    "enabled": False,
                    "connected": False,
                    "is_licensed": False,
                    "license_status": sub_status,
                    "waf_mode": "disabled",
                    "updated_at": int(datetime.now().timestamp()),
                    "blacklist_ips": {},
                    "whitelist_ips": {},
                    "blocked_countries": [],
                    "local_server_country": "BD",
                }
            else:
                sync_payload = {
                    "status": "ok",
                    "license_status": "active",
                    "is_licensed": True,
                    "blacklist": blacklist,
                    "whitelist": whitelist,
                    "blocked_countries": blocked_countries,
                    "user_rules": user_rules,
                    "url_whitelists": url_whitelists,
                    "config": {
                        "waf_mode": ref_ws.get("waf_mode", "protect"),
                        "learning_mode": bool(ref_ws.get("learning_mode", False)),
                        "is_licensed": True,
                        "protection_enabled": True,
                        "subscription_status": "active",
                        "license_status": "active",
                        "confidence_threshold": float(ref_ws.get("confidence_threshold") or 0.7),
                        "disable_xmlrpc": bool(ref_ws.get("disable_xmlrpc", True)),
                        "block_uploads_php": bool(ref_ws.get("block_uploads_php", True)),
                        "disable_directory_listing": bool(ref_ws.get("disable_directory_listing", True)),
                        "prevent_user_enumeration": bool(ref_ws.get("prevent_user_enumeration", True)),
                        "disable_file_editing": bool(ref_ws.get("disable_file_editing", True)),
                        "hide_wp_version": bool(ref_ws.get("hide_wp_version", True)),
                        "security_headers": bool(ref_ws.get("security_headers", True)),
                        "file_permissions_check": bool(ref_ws.get("file_permissions_check", True)),
                        "login_two_factor": bool(ref_ws.get("login_two_factor") or ref_ws.get("two_factor_enabled") or user_sec_doc.get("two_factor_enabled", False)),
                        "two_factor_enabled": bool(ref_ws.get("two_factor_enabled") or ref_ws.get("login_two_factor") or user_sec_doc.get("two_factor_enabled", False)),
                        "two_factor_roles": str(ref_ws.get("two_factor_roles") or user_sec_doc.get("two_factor_roles") or u_cfg.get("two_factor_roles", "admins")),
                        "two_factor_secret": str(ref_ws.get("two_factor_secret") or user_sec_doc.get("two_factor_secret") or ""),
                        "two_factor_recovery_codes": ref_ws.get("two_factor_recovery_codes") or user_sec_doc.get("two_factor_recovery_codes") or [],
                        "two_factor_method_totp": bool(u_cfg.get("two_factor_method_totp", True)),
                        "two_factor_method_email": bool(u_cfg.get("two_factor_method_email", True)),
                        "two_factor_method_backup": bool(u_cfg.get("two_factor_method_backup", True)),
                        "two_factor_max_attempts": int(u_cfg.get("two_factor_max_attempts", 3)),
                        "two_factor_lockout_hours": int(u_cfg.get("two_factor_lockout_hours", 24)),
                        "two_factor_remember_days": int(u_cfg.get("two_factor_remember_days", 0)),
                        "rate_limit": int(ref_ws.get("rate_limit_per_minute") or u_cfg.get("rate_limit_per_minute", 120)),
                        "auto_block_enabled": bool(ref_ws.get("auto_block_enabled", u_cfg.get("auto_block_enabled", True))),
                        "auto_block_threshold": u_cfg.get("auto_block_threshold", 10),
                        "auto_block_window": u_cfg.get("auto_block_window_hours", 24) * 3600,
                        "auto_block_duration": (u_cfg.get("auto_block_duration_hours", 24) or 24) * 3600,
                        "ddos_enabled": u_cfg.get("ddos_mitigation_enabled", True),
                        "under_attack_mode": bool(ref_ws.get("under_attack_mode", False)),
                        "custom_login_slug": ref_ws.get("custom_login_slug", ""),
                        "hide_login_url": bool(ref_ws.get("hide_login_url", False)),
                        "login_redirect_type": ref_ws.get("login_redirect_type", "404"),
                        "bot_challenge_mode": ref_ws.get("bot_challenge_mode", "hold_press"),
                        "max_login_attempts": int(ref_ws.get("max_login_attempts") or u_cfg.get("login_lockout_threshold", 5)),
                        "login_lockout_duration": int(ref_ws.get("login_lockout_duration") or u_cfg.get("login_lockout_duration_minutes", 60)),
                        "login_lockout_scope": str(ref_ws.get("login_lockout_scope") or u_cfg.get("login_lockout_scope", "gateway_only")),
                        "rate_limit_action": str(ref_ws.get("rate_limit_action") or u_cfg.get("rate_limit_action", "throttle_429")),
                        "hold_press_enabled": bool(ref_ws.get("hold_press_enabled", u_cfg.get("hold_press_enabled", False))),
                        "hold_press_duration_ms": int(ref_ws.get("hold_press_duration_ms") or u_cfg.get("hold_press_duration_ms", 2000)),
                        "turnstile_enabled": bool(ref_ws.get("turnstile_enabled", u_cfg.get("turnstile_enabled", False))),
                        "turnstile_mode": ref_ws.get("turnstile_mode") or u_cfg.get("turnstile_mode", "site_wide"),
                        "turnstile_theme": ref_ws.get("turnstile_theme") or u_cfg.get("turnstile_theme", "auto"),
                        "turnstile_site_key": ref_ws.get("turnstile_site_key") or u_cfg.get("turnstile_site_key", ""),
                        "turnstile_secret_key": ref_ws.get("turnstile_secret_key") or u_cfg.get("turnstile_secret_key", ""),
                        "admin_ip_whitelist_enabled": bool(ref_ws.get("admin_ip_whitelist_enabled", False)),
                        "admin_ip_whitelist": ref_ws.get("admin_ip_whitelist") or [],
                    },
                    "synced_at": datetime.now().isoformat(),
                }
                bl_map = {}
                for bip in blacklist:
                    if bip:
                        cip = str(bip).strip()
                        bl_map[cip] = True
                        if cip == "127.0.0.1":
                            bl_map["::1"] = True
                            bl_map["0.0.0.0"] = True
                        elif cip == "::1":
                            bl_map["127.0.0.1"] = True
                            bl_map["0.0.0.0"] = True

                fast_cache_json = {
                    "enabled": True,
                    "connected": True,
                    "is_licensed": True,
                    "license_status": "active",
                    "waf_mode": ref_ws.get("waf_mode", "protect"),
                    "updated_at": int(datetime.now().timestamp()),
                    "blacklist_ips": bl_map,
                    "blocked_countries": blocked_countries,
                    "local_server_country": "BD",
                }

            # Direct local disk fast-cache synchronization for 0ms zero-latency updates
            try:
                import json
                is_target_mahabub = any("localhost/mahabub" in (ws.get("url") or ws.get("domain") or "") for ws in ([ref_ws] if website_id else w_sites))
                disk_paths = [
                    os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", "..", "plugin_source", "mdefender-pro", "includes", "data", "waf_fast_cache.json")),
                ]
                if is_target_mahabub:
                    disk_paths.append(r"C:\xampp\htdocs\mahabub\wp-content\plugins\mdefender-pro\includes\data\waf_fast_cache.json")

                for dp in disk_paths:
                    try:
                        os.makedirs(os.path.dirname(dp), exist_ok=True)
                        with open(dp, "w", encoding="utf-8") as f:
                            json.dump(fast_cache_json, f, indent=2)
                    except Exception:
                        pass

                # Direct MySQL option sync for local XAMPP WordPress database if accessible
                try:
                    import phpserialize
                except Exception:
                    phpserialize = None

                # Fallback to PHP helper script to update WordPress options via mysqli
                try:
                    import subprocess
                    php_exe = r"C:\xampp\php\php.exe"
                    is_local_mahabub = is_target_mahabub
                    if os.path.exists(php_exe) and is_local_mahabub:
                        mahabub_doc = next((ws for ws in w_sites if "localhost/mahabub" in (ws.get("url") or ws.get("domain") or "")), ref_ws)
                        mb_harden = mahabub_doc.get("hardening") or {}
                        b_str = json.dumps(blacklist)
                        w_str = json.dumps(whitelist)
                        w_csv = ",".join(whitelist)

                        c_str = ",".join(blocked_countries)

                        uam_val = "yes" if (mahabub_doc.get("under_attack_mode") or sync_payload["config"].get("under_attack_mode")) else "no"

                        rate_limit_val = str(mahabub_doc.get("rate_limit_per_minute") or sync_payload["config"].get("rate_limit", 120))
                        rate_limit_action = str(mahabub_doc.get("rate_limit_action") or sync_payload["config"].get("rate_limit_action", "throttle_429"))

                        hold_en = "yes" if (mahabub_doc.get("hold_press_enabled") or sync_payload["config"].get("hold_press_enabled")) else "no"

                        hold_ms = str(mahabub_doc.get("hold_press_duration_ms") or sync_payload["config"].get("hold_press_duration_ms", 2000))

                        turn_en = "yes" if (mahabub_doc.get("turnstile_enabled") or sync_payload["config"].get("turnstile_enabled")) else "no"

                        turn_mode = str(mahabub_doc.get("turnstile_mode") or sync_payload["config"].get("turnstile_mode", "site_wide"))

                        turn_theme = str(mahabub_doc.get("turnstile_theme") or sync_payload["config"].get("turnstile_theme", "auto"))

                        xmlrpc_val = "yes" if mahabub_doc.get("disable_xmlrpc", sync_payload["config"].get("disable_xmlrpc", True)) else "no"

                        xmlrpc_mode = "complete" if xmlrpc_val == "yes" else "off"

                        file_edit_val = "yes" if mahabub_doc.get("disable_file_editing", sync_payload["config"].get("disable_file_editing", True)) else "no"

                        user_enum_val = "yes" if mahabub_doc.get("prevent_user_enumeration", sync_payload["config"].get("prevent_user_enumeration", True)) else "no"

                        wp_ver_val = "yes" if mahabub_doc.get("hide_wp_version", sync_payload["config"].get("hide_wp_version", True)) else "no"

                        uploads_php_val = "yes" if mahabub_doc.get("block_uploads_php", sync_payload["config"].get("block_uploads_php", True)) else "no"

                        sec_headers_val = "enabled" if mahabub_doc.get("security_headers", sync_payload["config"].get("security_headers", True)) else "disabled"

                        login_slug_val = str(mahabub_doc.get("custom_login_slug") or mb_harden.get("custom_login_slug") or "").strip()

                        hide_login_val = "yes" if (mahabub_doc.get("hide_login_url") or mb_harden.get("hide_login_url")) else "no" 

                        admin_ip_enabled_val = "enabled" if (mahabub_doc.get("admin_ip_whitelist_enabled") or mb_harden.get("admin_ip_whitelist_enabled")) else "disabled"

                        admin_ips = mahabub_doc.get("admin_ip_whitelist") or mb_harden.get("admin_ip_whitelist") or []

                        admin_ips_str = "\n".join([str(ip).strip() for ip in admin_ips if str(ip).strip()])

                        is_lic_val = 'yes' if is_site_licensed else 'no'
                        sub_stat_val = 'active' if is_site_licensed else sub_status
                        prot_en_val = 'yes' if is_site_licensed else 'no'
                        mode_val = (ref_ws.get("waf_mode", "protect") if is_site_licensed else 'disabled')

                        php_code = f"""

                        $c = @mysqli_connect('127.0.0.1', 'root', '', 'mahabub');

                        if ($c) {{

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_is_licensed', '{is_lic_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{is_lic_val}'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_subscription_status', '{sub_stat_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{sub_stat_val}'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_license_status', '{sub_stat_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{sub_stat_val}'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_protection_enabled', '{prot_en_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{prot_en_val}'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_mode', '{mode_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{mode_val}'");

                            $bl = json_decode('{b_str}', true);
                            $bl_ser = serialize($bl);
                            $wl = json_decode('{w_str}', true);
                            $wl_ser = serialize($wl);

                            $c_val = '{c_str}';
                            $w_val = '{w_csv}';

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_local_blacklist_cache', '" . mysqli_real_escape_string($c, $bl_ser) . "', 'yes') ON DUPLICATE KEY UPDATE option_value = '" . mysqli_real_escape_string($c, $bl_ser) . "'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_local_whitelist_cache', '" . mysqli_real_escape_string($c, $wl_ser) . "', 'yes') ON DUPLICATE KEY UPDATE option_value = '" . mysqli_real_escape_string($c, $wl_ser) . "'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_ip_whitelist', '" . mysqli_real_escape_string($c, $w_val) . "', 'yes') ON DUPLICATE KEY UPDATE option_value = '" . mysqli_real_escape_string($c, $w_val) . "'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_blocked_countries', '" . mysqli_real_escape_string($c, $c_val) . "', 'yes') ON DUPLICATE KEY UPDATE option_value = '" . mysqli_real_escape_string($c, $c_val) . "'");

                            

                            $uam = '{uam_val}';

                            $rate_limit_val = '{rate_limit_val}';

                            $rate_limit_action = '{rate_limit_action}';

                            $hold_en = '{hold_en}';

                            $hold_ms = '{hold_ms}';

                            $turn_en = '{turn_en}';

                            $turn_mode = '{turn_mode}';

                            $turn_theme = '{turn_theme}';



                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_under_attack_mode', '$uam', 'yes') ON DUPLICATE KEY UPDATE option_value = '$uam'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_under_attack_mode', '$uam', 'yes') ON DUPLICATE KEY UPDATE option_value = '$uam'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_rate_limit', '$rate_limit_val', 'yes') ON DUPLICATE KEY UPDATE option_value = '$rate_limit_val'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_rate_limit_per_minute', '$rate_limit_val', 'yes') ON DUPLICATE KEY UPDATE option_value = '$rate_limit_val'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_rate_limit_action', '$rate_limit_action', 'yes') ON DUPLICATE KEY UPDATE option_value = '$rate_limit_action'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_rate_limit_action', '$rate_limit_action', 'yes') ON DUPLICATE KEY UPDATE option_value = '$rate_limit_action'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_hold_press_enabled', '$hold_en', 'yes') ON DUPLICATE KEY UPDATE option_value = '$hold_en'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_hold_press_duration_ms', '$hold_ms', 'yes') ON DUPLICATE KEY UPDATE option_value = '$hold_ms'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_turnstile_enabled', '$turn_en', 'yes') ON DUPLICATE KEY UPDATE option_value = '$turn_en'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_turnstile_enabled', '$turn_en', 'yes') ON DUPLICATE KEY UPDATE option_value = '$turn_en'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_turnstile_mode', '$turn_mode', 'yes') ON DUPLICATE KEY UPDATE option_value = '$turn_mode'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_turnstile_mode', '$turn_mode', 'yes') ON DUPLICATE KEY UPDATE option_value = '$turn_mode'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_turnstile_theme', '$turn_theme', 'yes') ON DUPLICATE KEY UPDATE option_value = '$turn_theme'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_turnstile_theme', '$turn_theme', 'yes') ON DUPLICATE KEY UPDATE option_value = '$turn_theme'");

                            

                            // Security Hardening Suite Options Sync

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_disable_xmlrpc', '{xmlrpc_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{xmlrpc_val}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_xmlrpc_mode', '{xmlrpc_mode}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{xmlrpc_mode}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_disable_file_editing', '{file_edit_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{file_edit_val}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_disable_file_editor', '{file_edit_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{file_edit_val}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_fw_prevent_user_enumeration', '{user_enum_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{user_enum_val}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_user_enumeration', '{'enabled' if xmlrpc_val == 'yes' else 'disabled'}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{'enabled' if xmlrpc_val == 'yes' else 'disabled'}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_hide_wp_version', '{wp_ver_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{wp_ver_val}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_block_uploads_php', '{uploads_php_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{uploads_php_val}'");

                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_security_headers', '{sec_headers_val}', 'yes') ON DUPLICATE KEY UPDATE option_value = '{sec_headers_val}'");

                            $login_slug_val = '{login_slug_val}';
                            $hide_login_val = '{hide_login_val}';

                            if (!empty($login_slug_val) && $hide_login_val === 'yes') {{

                                mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_login_rename', '$login_slug_val', 'yes') ON DUPLICATE KEY UPDATE option_value = '$login_slug_val'");
                                mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_custom_login_slug', '$login_slug_val', 'yes') ON DUPLICATE KEY UPDATE option_value = '$login_slug_val'");
                                mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_hide_login_url', 'yes', 'yes') ON DUPLICATE KEY UPDATE option_value = 'yes'");
                                mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_hide_login_url', 'yes', 'yes') ON DUPLICATE KEY UPDATE option_value = 'yes'");

                            }} else {{

                                mysqli_query($c, "DELETE FROM wp_options WHERE option_name IN ('waf_harden_login_rename', 'waf_harden_hide_login_url', 'waf_hide_login_url', 'waf_custom_login_slug')");

                            }}

                            $admin_ip_en = '{admin_ip_enabled_val}';
                            $admin_wl = mysqli_real_escape_string($c, '{admin_ips_str}');
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_admin_ip_enabled', '$admin_ip_en', 'yes') ON DUPLICATE KEY UPDATE option_value = '$admin_ip_en'");
                            mysqli_query($c, "INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('waf_harden_admin_whitelist', '$admin_wl', 'yes') ON DUPLICATE KEY UPDATE option_value = '$admin_wl'");

                            

                            // Synchronize wp_waf_blacklist MySQL table

                            if (empty($bl)) {{

                                mysqli_query($c, "DELETE FROM wp_waf_blacklist");

                            }} else {{

                                $escaped = array_map(function($ip) use ($c) {{ return "'" . mysqli_real_escape_string($c, $ip) . "'"; }}, $bl);

                                $in_clause = implode(',', $escaped);

                                mysqli_query($c, "DELETE FROM wp_waf_blacklist WHERE ip NOT IN ($in_clause)");

                                foreach ($bl as $b_ip) {{

                                    $b_esc = mysqli_real_escape_string($c, $b_ip);

                                    $chk = mysqli_query($c, "SELECT id FROM wp_waf_blacklist WHERE ip = '$b_esc' LIMIT 1");

                                    if (mysqli_num_rows($chk) == 0) {{

                                        mysqli_query($c, "INSERT INTO wp_waf_blacklist (ip, reason, type, auto_blocked, blocked_at) VALUES ('$b_esc', 'Synced from MDefender-Pro Cloud', 'permanent', 0, NOW())");

                                    }}

                                }}

                            }}

                            mysqli_query($c, "DELETE FROM wp_options WHERE option_name LIKE '_transient_waf_attack_cnt_%' OR option_name LIKE '_transient_timeout_waf_attack_cnt_%'");

                            mysqli_close($c);

                        }}

                        """

                        sub_res = subprocess.run([php_exe, "-r", php_code], capture_output=True, text=True, timeout=5)
                        if sub_res.returncode != 0 or sub_res.stderr:
                            print(f"[WAF MySQL Sync Error]: {sub_res.stderr}")
                        else:
                            print(f"[WAF MySQL Sync Success]: {sub_res.stdout.strip()}")

                except Exception:

                    pass

            except Exception:

                pass



            def _sync_single_target(target_info):

                clean_url, api_key, site_token = target_info

                if not clean_url:

                    return

                try:

                    from src.utils.wp_origin_client import dispatch_wp_sync

                    # Match site-specific custom login slug, rate limit, and security policies to prevent cross-site slug pollution
                    target_payload = dict(sync_payload)
                    target_config = dict(sync_payload.get("config", {}))
                    target_ws = None
                    clean_norm = clean_url.rstrip("/").lower()
                    # 1. Exact match pass
                    for ws in w_sites:
                        ru = (ws.get("url") or "").strip().rstrip("/").lower()
                        dom = (ws.get("domain") or "").strip().rstrip("/").lower()
                        if ru and (ru == clean_norm or clean_norm.endswith(ru) or ru.endswith(clean_norm)):
                            target_ws = ws
                            break
                        if dom and (dom == clean_norm.replace("http://", "").replace("https://", "")):
                            target_ws = ws
                            break
                    # 2. Loose fallback pass
                    if not target_ws:
                        for ws in w_sites:
                            dom = (ws.get("domain") or "").strip().rstrip("/").lower()
                            ru = (ws.get("url") or "").strip().rstrip("/").lower()
                            if (dom and dom in clean_norm) or (ru and ru in clean_norm):
                                target_ws = ws
                                break
                    if not target_ws:
                        target_ws = ref_ws
                    if target_ws:
                        mb_h = target_ws.get("hardening") or {}
                        effective_slug = str(target_ws.get("custom_login_slug") or mb_h.get("custom_login_slug") or "").strip()
                        effective_hide = bool(target_ws.get("hide_login_url", mb_h.get("hide_login_url", False)))
                        target_config["custom_login_slug"] = effective_slug if effective_hide else ""
                        target_config["hide_login_url"] = effective_hide
                        target_config["login_redirect_type"] = str(target_ws.get("login_redirect_type", mb_h.get("login_redirect_type", "404"))).strip()
                        target_config["admin_ip_whitelist_enabled"] = bool(target_ws.get("admin_ip_whitelist_enabled", mb_h.get("admin_ip_whitelist_enabled", False)))
                        target_config["admin_ip_whitelist"] = target_ws.get("admin_ip_whitelist") or mb_h.get("admin_ip_whitelist") or []
                        if target_ws.get("rate_limit_per_minute"):
                            target_config["rate_limit"] = int(target_ws.get("rate_limit_per_minute"))
                        if target_ws.get("rate_limit_action"):
                            target_config["rate_limit_action"] = str(target_ws.get("rate_limit_action"))
                        if "under_attack_mode" in target_ws:
                            target_config["under_attack_mode"] = bool(target_ws.get("under_attack_mode"))
                        if "two_factor_enabled" in target_ws or "login_two_factor" in target_ws:
                            site_2fa = bool(target_ws.get("two_factor_enabled", target_ws.get("login_two_factor", False)))
                            target_config["two_factor_enabled"] = site_2fa
                            target_config["login_two_factor"] = site_2fa
                            if target_ws.get("two_factor_secret"):
                                target_config["two_factor_secret"] = str(target_ws.get("two_factor_secret"))
                            if target_ws.get("two_factor_recovery_codes"):
                                target_config["two_factor_recovery_codes"] = target_ws.get("two_factor_recovery_codes")
                    target_payload["config"] = target_config

                    site_obj = dict(target_ws or {})
                    site_obj.setdefault("url", clean_url)
                    if api_key and not site_obj.get("api_key"):
                        site_obj["api_key"] = api_key
                    if site_token and not site_obj.get("site_token"):
                        site_obj["site_token"] = site_token

                    dispatch_wp_sync(
                        site_obj,
                        payload=target_payload,
                        method="POST",
                        timeout=6.0,
                        db=db,
                    )

                except Exception:

                    pass



            if unique_targets:

                import concurrent.futures

                with concurrent.futures.ThreadPoolExecutor(max_workers=min(12, len(unique_targets) * 2)) as executor:

                    list(executor.map(_sync_single_target, unique_targets))

        except Exception:

            pass



    if wait:
        _do_sync()
    else:
        threading.Thread(target=_do_sync, daemon=True).start()





@router.get("/site/{website_id}")

async def wordpress_site_status(website_id: str, user=Depends(get_current_user)):

    website = get_owned_website(user, website_id)

    db = MongoDB()

    wp = db.wordpress_sites.find_one({"website_id": website_id})

    if not wp or not wp.get("connected"):

        return success({

            "connected": False,

            "message": "WordPress plugin not connected yet. See installation instructions.",

            "installation": "/api/v1/websites/{id}/installation",

        })

    return success({

        "connected": True,

        "domain": wp.get("domain"),

        "plugin_version": wp.get("plugin_version"),

        "php_version": wp.get("php_version"),

        "wp_version": wp.get("wp_version"),

        "status": wp.get("status"),

        "connected_at": wp.get("connected_at").isoformat() if wp.get("connected_at") else None,

        "last_heartbeat": wp.get("last_heartbeat").isoformat() if wp.get("last_heartbeat") else None,

        "last_stats": wp.get("last_stats"),

    })





@router.post("/site/{website_id}/disconnect")

async def disconnect_wordpress(website_id: str, user=Depends(get_current_user)):

    website = get_owned_website(user, website_id)

    db = MongoDB()

    db.websites.update_one(

        {"_id": website_id},

        {"$set": {"wordpress_connection": {"connected": False}, "updated_at": datetime.now()}},

    )

    db.wordpress_sites.update_one(

        {"website_id": website_id},

        {"$set": {"connected": False, "status": "offline"}},

    )

    try:
        disc_domain = website.get("domain") or website.get("url") or "WordPress Site"
        NotificationService(db).notify(
            user["id"],
            title=f"Website Disconnected: {disc_domain}",
            message=f"{disc_domain} has been disconnected and is no longer receiving real-time plugin protection.",
            category="website_disconnected",
            website_id=str(website_id),
            data={"website_domain": disc_domain, "domain": disc_domain},
        )
    except Exception:
        pass

    return success(message="WordPress connection removed")


@router.post("/disconnect")
async def agent_disconnect_wordpress(body: AgentDisconnectRequest, request: Request):
    """Allows WordPress agent to signal cloud upon user disconnect or deactivation."""
    db = MongoDB()
    auth_header = request.headers.get("Authorization", "")
    bearer_key = auth_header.replace("Bearer ", "") if auth_header.startswith("Bearer ") else ""
    api_key = (body.api_key or bearer_key or request.headers.get("X-API-Key") or "").strip()
    if not api_key or len(api_key) < 16:
        raise HTTPException(status_code=401, detail="Valid API key is required to disconnect WordPress site.")

    website = None
    if body.website_id:
        candidate = db.websites.find_one({"_id": body.website_id}) or db.websites.find_one({"id": body.website_id})
        if candidate and candidate.get("api_key") == api_key:
            website = candidate

    if not website and (body.domain or api_key):
        auth_data = verify_api_key(db, api_key, body.domain or "")
        if auth_data and auth_data.get("website"):
            website = auth_data["website"]

    if not website:
        raise HTTPException(status_code=403, detail="API key does not match the target WordPress site.")

    if website:
        site_id = website.get("_id") or website.get("id")
        db.websites.update_one(
            {"_id": site_id},
            {"$set": {
                "wordpress_connection.connected": False,
                "status": "disconnected",
                "updated_at": datetime.now()
            }}
        )
        db.wordpress_sites.update_one(
            {"website_id": str(site_id)},
            {"$set": {"connected": False, "status": "offline"}}
        )
        try:
            owner_id = website.get("user_id")
            disc_domain = website.get("domain") or website.get("url") or body.domain or "WordPress Site"
            if owner_id:
                NotificationService(db).notify(
                    str(owner_id),
                    title=f"Website Disconnected: {disc_domain}",
                    message=f"The MDefender Pro plugin on {disc_domain} was disconnected or deactivated.",
                    category="website_disconnected",
                    website_id=str(site_id),
                    data={"website_domain": disc_domain, "domain": disc_domain},
                )
        except Exception:
            pass
        return success(message="Agent successfully disconnected from cloud fleet.")

    return success(message="Disconnected locally.")


@router.post("/site/{website_id}/sso-token")
async def generate_wordpress_sso_token(website_id: str, user=Depends(get_current_user)):
    """Generate a single-use 60-second cryptographic HMAC SSO magic login token for 1-Click WP-Admin access."""
    website = get_owned_website(user, website_id)
    db = MongoDB()

    # Strict License Slot Gate: Unlicensed sites cannot use 1-Click SSO
    from src.services.license_slot_service import LicenseSlotService
    uid_str = str(user.get("id") or user.get("_id"))
    is_licensed, reason = LicenseSlotService(db).verify_edge_license(
        website_id=website_id,
        user_id=uid_str
    )
    if not is_licensed:
        user_lic = LicenseSlotService(db).resolve_user_license_state(user)
        if user_lic.get("is_trial_active") or user_lic.get("is_paid") or user.get("role") in ("admin", "super_admin"):
            LicenseSlotService(db).assign_slot(uid_str, website_id)
            is_licensed = True
    if not is_licensed:
        raise HTTPException(
            status_code=403,
            detail="1-Click WP-Admin SSO requires an active license slot for this website. Please assign a slot from the dashboard."
        )

    # 1. Resolve site domain and base target URL
    raw_domain = website.get("domain") or website.get("url") or ""
    site_url = website.get("url") or f"https://{raw_domain}"
    if not site_url.startswith(("http://", "https://")):
        site_url = f"https://{site_url}"

    import urllib.parse
    parsed_target = urllib.parse.urlparse(site_url)
    clean_host = (parsed_target.hostname or raw_domain.split("/")[0]).strip()
    clean_host = re.sub(r"^www\.", "", clean_host, flags=re.IGNORECASE).strip()
    path_part = parsed_target.path.strip("/")
    if path_part and clean_host in ("localhost", "127.0.0.1"):
        domain_for_payload = f"{clean_host}/{path_part}"
    else:
        domain_for_payload = clean_host

    # 2. Resolve secret token (prefer shared site_token / user api_key which WordPress stores)
    conn = website.get("wordpress_connection", {})
    site_token = conn.get("raw_site_token") or website.get("site_token") or user.get("api_key") or conn.get("api_key") or website.get("api_key") or ""

    if not site_token:
        wp_site = db.wordpress_sites.find_one({"$or": [{"website_id": website_id}, {"domain": clean_host}]})
        if wp_site:
            site_token = wp_site.get("site_token") or wp_site.get("api_key") or ""
            if not site_url and wp_site.get("url"):
                site_url = wp_site.get("url")

    if not site_token:
        site_token = user.get("api_key", "")

    # 3. Generate 60-second one-time cryptographic HMAC token
    import time
    import hmac
    import hashlib
    import secrets

    ts = int(time.time())
    nonce = secrets.token_hex(16)
    user_email = user.get("email") or user.get("username") or "admin"

    payload = f"{website_id}:{domain_for_payload}:{user_email}:{ts}:{nonce}"
    sig = hmac.new(site_token.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()

    clean_target = site_url.rstrip("/")
    sso_url = f"{clean_target}/?mdefender_sso=1&token={sig}&ts={ts}&nonce={nonce}&email={urllib.parse.quote(user_email)}&sid={website_id}"

    res = success({
        "sso_url": sso_url,
        "expires_in": 60,
        "domain": clean_host
    })
    res["sso_url"] = sso_url
    return res





def _generate_site_token():

    return uuid.uuid4().hex + uuid.uuid4().hex





def _hash_token(token):

    import hashlib

    return hashlib.sha256(token.encode()).hexdigest()





# -----------------------------------------------------------------------------

# WordPress Core Version & Integrity Management Endpoints

# -----------------------------------------------------------------------------

from src.services.wordpress_core_service import WordPressCoreService





class CorePolicyRequest(BaseModel):

    policy: str = "minor"





@router.get("/core/status")
async def get_wordpress_core_status(user=Depends(get_current_user)):
    """Fleet-wide WordPress Core versions, official WP.org release, and checksum integrity."""
    user_id = str(user.get("id") or user.get("_id") or "")
    svc = WordPressCoreService()
    matrix = svc.get_fleet_core_matrix(user_id=user_id)
    if user.get("team_member_context") and isinstance(matrix, dict) and isinstance(matrix.get("sites"), list):
        from src.api.v1.deps import filter_sites_by_team_scope
        scoped = filter_sites_by_team_scope(user, matrix["sites"])
        matrix["sites"] = scoped
        if "total_sites" in matrix:
            matrix["total_sites"] = len(scoped)
    return success(matrix)





@router.post("/core/{website_id}/verify-checksums")
async def verify_site_core_checksums(website_id: str, user=Depends(get_current_user)):
    """Run real MD5 verification against official WordPress.org SVN release checksums."""
    get_licensed_website(user, website_id)

    user_id = str(user.get("id") or user.get("_id") or "")

    svc = WordPressCoreService()

    try:

        report = svc.verify_website_core_checksums(website_id=website_id, user_id=user_id)

        return success(report)

    except Exception as e:

        raise HTTPException(status_code=400, detail=str(e))





@router.post("/core/{website_id}/auto-update-policy")

async def update_core_auto_update_policy(website_id: str, body: CorePolicyRequest, user=Depends(get_current_user)):

    """Configure auto-update policy (minor, all, disabled)."""

    get_licensed_website(user, website_id)

    user_id = str(user.get("id") or user.get("_id") or "")

    svc = WordPressCoreService()

    res = svc.set_auto_update_policy(website_id=website_id, policy=body.policy, user_id=user_id)

    return success(res)





@router.post("/core/{website_id}/update")
async def update_site_core(website_id: str, user=Depends(get_current_user)):
    """Trigger 1-click update to the latest official stable WordPress release."""
    get_licensed_website(user, website_id)
    user_id = str(user.get("id") or user.get("_id") or "")
    svc = WordPressCoreService()
    res = svc.update_core(website_id=website_id, user_id=user_id)
    return success(res)


@router.post("/core/update-all")
async def update_all_sites_core(user=Depends(get_current_user)):
    """Trigger bulk upgrade across all fleet sites to latest official stable WordPress release."""
    if not user.get("is_admin") and user.get("role") not in ("admin", "super_admin"):
        from src.services.license_slot_service import LicenseSlotService
        lic_state = LicenseSlotService(MongoDB()).resolve_user_license_state(user)
        if not lic_state.get("is_paid") and not lic_state.get("is_trial_active"):
            raise HTTPException(status_code=402, detail="Active subscription required for fleet updates.")
    user_id = str(user.get("id") or user.get("_id") or "")
    svc = WordPressCoreService()
    if user.get("team_member_context"):
        from src.api.v1.deps import filter_sites_by_team_scope
        db = MongoDB()
        all_sites = list(db.websites.find({"user_id": user_id}))
        scoped = filter_sites_by_team_scope(user, all_sites)
        results = [svc.update_core(website_id=str(s.get("_id") or s.get("id")), user_id=user_id) for s in scoped]
        return success({"updated": len(results), "results": results})
    res = svc.update_all_fleet(user_id=user_id)
    return success(res)


@router.post("/core/{website_id}/repair-all")
async def repair_all_site_core_files(website_id: str, user=Depends(get_current_user)):
    """One-click repair all corrupted/modified core files on the WordPress website."""
    get_licensed_website(user, website_id)
    user_id = str(user.get("id") or user.get("_id") or "")
    svc = WordPressCoreService()
    try:
        res = svc.repair_all_core_files(website_id=website_id, user_id=user_id)
        return success(res)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

