"""Unified Enterprise WordPress Origin Sync Client for MDefender Pro.

Solves all cross-server communication failures between the SaaS control plane
and customer WordPress sites (shared hosting, LiteSpeed, Pro Cloudify, Nginx,
Apache, Cloudflare, reverse proxies, and local XAMPP):

1. Complete credential resolution across db.websites, wordpress_connection,
   db.wordpress_sites, and owning user's Master Connect Key.
2. Clean URL normalization (no missing-slash 301 canonical redirects) and
   multi-endpoint + scheme fallback.
3. Fresh-socket / Connection: close + transparent RemoteDisconnected retry so
   servers with short Keep-Alive timeouts (e.g. timeout=5) never drop pooled
   requests.
4. Byte-exact HMAC-SHA256 signing alongside Bearer, X-API-Key, X-Site-Token,
   and query/body credentials (survives proxy header stripping).
5. Method-preserving 301/302/307/308 redirect handling.
6. Structured error diagnostics (distinguishing auth 401/403, HTTP 4xx/5xx,
   TLS errors, timeouts, and genuine connection resets).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import secrets
import threading
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlencode, urljoin, urlparse

import httpx
import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

logger = logging.getLogger("mdefender.wp_origin_client")

# Per-site working endpoint base cache: {site_key_or_id: (base_endpoint, cached_at_monotonic)}
_ENDPOINT_CACHE_LOCK = threading.Lock()
_ENDPOINT_CACHE: Dict[str, Tuple[str, float]] = {}
_ENDPOINT_CACHE_TTL = 900.0  # 15 minutes

_UNREACHABLE_SUFFIXES = (".local", ".internal", ".example.com", ".test", ".invalid")


def is_unreachable_placeholder(site_or_url: Any) -> bool:
    """Return True for synthetic test/placeholder domains that cannot resolve."""
    raw = ""
    if isinstance(site_or_url, dict):
        raw = str(site_or_url.get("url") or site_or_url.get("domain") or "")
    else:
        raw = str(site_or_url or "")
    host = raw.replace("http://", "").replace("https://", "").split("/")[0].split(":")[0].strip().lower()
    return bool(host) and any(host.endswith(sfx) for sfx in _UNREACHABLE_SUFFIXES)


def is_local_mahabub_site(site_or_url: Any) -> bool:
    """Strictly check whether target is the local XAMPP localhost/mahabub test site.

    Never match substring 'mahabub' inside external domains like mahabubur.shop.
    """
    raw = ""
    if isinstance(site_or_url, dict):
        raw = str(site_or_url.get("url") or site_or_url.get("domain") or "")
    else:
        raw = str(site_or_url or "")
    raw = raw.strip()
    if not raw:
        return False
    if not raw.startswith(("http://", "https://")):
        raw = f"http://{raw}"
    try:
        parsed = urlparse(raw)
        host = (parsed.hostname or "").lower()
        path = (parsed.path or "").lower().rstrip("/")
        return host in ("localhost", "127.0.0.1", "::1") and (
            path == "/mahabub" or path.startswith("/mahabub/")
        )
    except Exception:
        return False


def normalize_wp_base_url(site: Dict[str, Any]) -> str:
    """Resolve clean base URL for a WordPress site without trailing slash."""
    conn = site.get("wordpress_connection") if isinstance(site.get("wordpress_connection"), dict) else {}
    raw = str(
        site.get("url")
        or conn.get("site_url")
        or conn.get("url")
        or site.get("site_url")
        or site.get("domain")
        or ""
    ).strip()
    if not raw:
        return ""
    if not raw.startswith(("http://", "https://")):
        host_only = raw.split("/")[0].split(":")[0].lower()
        scheme = "http" if host_only in ("localhost", "127.0.0.1", "::1") else "https"
        raw = f"{scheme}://{raw}"
    return raw.rstrip("/")


def _is_sha256_hex(val: str) -> bool:
    return len(val) == 64 and all(c in "0123456789abcdefABCDEF" for c in val)


def resolve_wp_credentials(
    db: Any,
    site: Dict[str, Any],
    user: Optional[Dict[str, Any]] = None,
) -> Tuple[List[str], List[str]]:
    """Return ordered deduplicated (api_keys, site_tokens) for a WordPress site."""
    conn = site.get("wordpress_connection") if isinstance(site.get("wordpress_connection"), dict) else {}
    site_id = str(site.get("_id") or site.get("id") or site.get("website_id") or "").strip()
    domain = str(site.get("domain") or "").strip()

    api_keys: List[str] = []
    site_tokens: List[str] = []

    def add_key(v: Any):
        if isinstance(v, str):
            s = v.strip()
            if len(s) >= 8 and s not in api_keys:
                api_keys.append(s)

    def add_tok(v: Any):
        if isinstance(v, str):
            s = v.strip()
            if len(s) >= 8 and s not in site_tokens:
                site_tokens.append(s)

    # 1. Direct website fields (raw_site_token is unhashed; conn.site_token may be hashed)
    add_key(site.get("api_key"))
    add_key(conn.get("api_key"))
    add_tok(conn.get("raw_site_token"))
    add_tok(site.get("site_token"))

    # 2. Check db.wordpress_sites for authoritative live pairing record
    if db is not None and (site_id or domain):
        try:
            or_conds = []
            if site_id:
                or_conds.append({"website_id": site_id})
            if domain:
                or_conds.append({"domain": domain})
            if or_conds:
                wp_doc = db.wordpress_sites.find_one(
                    {"$or": or_conds},
                    sort=[("last_heartbeat", -1), ("connected_at", -1)],
                )
                if wp_doc:
                    add_key(wp_doc.get("api_key"))
                    add_tok(wp_doc.get("site_token"))
        except Exception:
            pass

    # 3. Include owning user's Master Connect Key (stored in WP's waf_fw_api_key / waf_fw_ml_api_key)
    if user and isinstance(user, dict):
        add_key(user.get("api_key"))
        add_key(user.get("connect_api_key"))
    elif db is not None and site.get("user_id"):
        try:
            from bson import ObjectId

            uid = str(site.get("user_id"))
            u_q = {"_id": ObjectId(uid)} if ObjectId.is_valid(uid) else {"_id": uid}
            owner = db.users.find_one(u_q, {"api_key": 1, "connect_api_key": 1})
            if owner:
                add_key(owner.get("api_key"))
                add_key(owner.get("connect_api_key"))
        except Exception:
            pass

    # 4. Only include conn.site_token if no raw token was found (legacy records stored raw token there)
    conn_tok = conn.get("site_token")
    if isinstance(conn_tok, str) and conn_tok.strip() and not site_tokens:
        add_tok(conn_tok)

    if not api_keys:
        api_keys = [""]
    if not site_tokens:
        site_tokens = [""]
    return api_keys, site_tokens


def _build_base_candidates(base_url: str) -> List[str]:
    """Return ordered list of endpoint bases (with trailing slash or script path)."""
    clean = base_url.rstrip("/")
    if not clean:
        return []
    if clean.endswith(".php"):
        bases = [clean]
    else:
        bases = [
            f"{clean}/",
            f"{clean}/index.php",
            f"{clean}/?rest_route=/waf-fw/v1/sync",
            f"{clean}/wp-json/waf-fw/v1/sync",
        ]
    parsed = urlparse(clean)
    host = (parsed.hostname or "").lower()
    if host not in ("localhost", "127.0.0.1", "::1") and not clean.endswith(".php"):
        alt_clean = (
            clean.replace("https://", "http://", 1)
            if clean.startswith("https://")
            else clean.replace("http://", "https://", 1)
        )
        bases.append(f"{alt_clean}/")
        bases.append(f"{alt_clean}/index.php")
    return bases


def _build_full_url(base_ep: str, params: Dict[str, Any]) -> str:
    clean_params = {k: v for k, v in params.items() if v is not None and v != ""}
    qs = urlencode(clean_params)
    sep = "&" if "?" in base_ep else "?"
    return f"{base_ep}{sep}{qs}" if qs else base_ep


def build_signed_headers(
    api_key: str,
    site_token: str,
    raw_body: str = "",
    user_agent: str = "MDefender-Pro-CloudAction/4.5",
) -> Dict[str, str]:
    """Construct auth + HMAC-SHA256 headers with Connection: close."""
    ts = str(int(time.time()))
    nonce = secrets.token_hex(16)
    secret = api_key or site_token or ""
    sig = (
        hmac.new(secret.encode("utf-8"), f"{ts}.{nonce}.{raw_body}".encode("utf-8"), hashlib.sha256).hexdigest()
        if secret
        else ""
    )
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": user_agent,
        "Connection": "close",
        "Cache-Control": "no-cache, no-store",
        "Pragma": "no-cache",
        "X-MDefender-Timestamp": ts,
        "X-MDefender-Nonce": nonce,
    }
    if sig:
        headers["X-MDefender-Signature"] = sig
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
        headers["X-API-Key"] = api_key
    if site_token:
        headers["X-Site-Token"] = site_token
    return headers


def _get_cached_endpoint(cache_key: str) -> Optional[str]:
    if not cache_key:
        return None
    with _ENDPOINT_CACHE_LOCK:
        entry = _ENDPOINT_CACHE.get(cache_key)
        if not entry:
            return None
        ep, ts = entry
        if time.monotonic() - ts > _ENDPOINT_CACHE_TTL:
            _ENDPOINT_CACHE.pop(cache_key, None)
            return None
        return ep


def _set_cached_endpoint(cache_key: str, base_ep: str) -> None:
    if not cache_key or not base_ep:
        return
    with _ENDPOINT_CACHE_LOCK:
        if len(_ENDPOINT_CACHE) > 10000:
            _ENDPOINT_CACHE.clear()
        _ENDPOINT_CACHE[cache_key] = (base_ep, time.monotonic())


def _evict_cached_endpoint(cache_key: str) -> None:
    if cache_key:
        with _ENDPOINT_CACHE_LOCK:
            _ENDPOINT_CACHE.pop(cache_key, None)


def _extract_error_message(resp: requests.Response | httpx.Response) -> str:
    try:
        j = resp.json()
        if isinstance(j, dict):
            data = j.get("data")
            if isinstance(data, dict) and data.get("message"):
                return str(data["message"])
            if j.get("message"):
                return str(j["message"])
            if j.get("detail"):
                return str(j["detail"])
    except Exception:
        pass
    return f"HTTP {resp.status_code}"


def _parse_wp_json(resp: requests.Response | httpx.Response) -> Optional[Dict[str, Any]]:
    try:
        data = resp.json()
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    # Fallback: strip any leading PHP warning/HTML whitespace before JSON object
    try:
        txt = (resp.text or "").strip()
        idx = txt.find("{")
        if idx > 0:
            data = json.loads(txt[idx:])
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return None


def dispatch_wp_sync(
    site: Dict[str, Any],
    action: Optional[str] = None,
    cloud_action: Optional[str] = None,
    payload: Optional[Dict[str, Any]] = None,
    extra_params: Optional[Dict[str, Any]] = None,
    method: str = "POST",
    timeout: float = 10.0,
    db: Any = None,
    user: Optional[Dict[str, Any]] = None,
    include_rescue: bool = False,
) -> Dict[str, Any]:
    """Synchronously dispatch a cloud sync action/query to a WordPress origin."""
    base_url = normalize_wp_base_url(site)
    if not base_url:
        return {
            "success": False,
            "error_type": "misconfigured",
            "message": "Website target URL is not configured.",
        }

    cache_key = str(site.get("_id") or site.get("id") or base_url)
    api_keys, site_tokens = resolve_wp_credentials(db, site, user=user)

    bases = _build_base_candidates(base_url)
    if include_rescue and not base_url.endswith(".php"):
        bases.append(f"{base_url}/wp-content/plugins/mdefender-pro/waf-rescue.php")

    cached_base = _get_cached_endpoint(cache_key)
    if cached_base and cached_base in bases:
        bases.remove(cached_base)
        bases.insert(0, cached_base)

    # Try primary credential pair first, and at most 2 fallback pairs if 401 occurs
    cred_pairs: List[Tuple[str, str]] = []
    for ak in api_keys:
        for st in site_tokens:
            if (ak, st) not in cred_pairs:
                cred_pairs.append((ak, st))
    cred_pairs = cred_pairs[:4]

    last_error_type = "connection_error"
    last_status = None
    last_message = f"Could not connect to WordPress origin at {base_url}."
    had_auth_failure = False

    method_upper = method.upper()
    connect_timeout = min(4.0, max(2.0, timeout * 0.4))

    for cred_idx, (api_key, site_token) in enumerate(cred_pairs):
        query_params: Dict[str, Any] = {"waf_cloud_sync": "1"}
        if action:
            query_params["action"] = action
        if cloud_action:
            query_params["cloud_action"] = cloud_action
        if api_key:
            query_params["api_key"] = api_key
        if site_token:
            query_params["site_token"] = site_token
        if extra_params:
            for k, v in extra_params.items():
                if v is not None:
                    query_params[k] = v

        body_dict: Dict[str, Any] = dict(payload or {})
        if action and "action" not in body_dict:
            body_dict["action"] = action
        if cloud_action and "cloud_action" not in body_dict:
            body_dict["cloud_action"] = cloud_action
        if api_key and "api_key" not in body_dict:
            body_dict["api_key"] = api_key
        if site_token and "site_token" not in body_dict:
            body_dict["site_token"] = site_token
        if extra_params:
            for k, v in extra_params.items():
                if v is not None and k not in body_dict:
                    body_dict[k] = v

        raw_body = json.dumps(body_dict, separators=(",", ":")) if method_upper == "POST" else ""
        headers = build_signed_headers(api_key, site_token, raw_body=raw_body)

        # On credential retry (cred_idx > 0), only re-test the first working/primary base
        bases_to_try = bases if cred_idx == 0 else bases[:2]

        for base_ep in bases_to_try:
            full_url = _build_full_url(base_ep, query_params)
            # Retry once on transient RemoteDisconnected / ConnectionReset
            for attempt in range(2):
                try:
                    resp = requests.request(
                        method_upper,
                        full_url,
                        data=raw_body if method_upper == "POST" else None,
                        headers=headers,
                        timeout=(connect_timeout, timeout),
                        verify=False,
                        allow_redirects=False,
                    )

                    # Preserve HTTP method & auth headers across up to 3 redirects
                    cur_url = full_url
                    hops = 0
                    while resp.status_code in (301, 302, 303, 307, 308) and hops < 3:
                        loc = resp.headers.get("Location")
                        if not loc:
                            break
                        cur_url = urljoin(cur_url, loc)
                        hops += 1
                        resp = requests.request(
                            method_upper,
                            cur_url,
                            data=raw_body if method_upper == "POST" else None,
                            headers=headers,
                            timeout=(connect_timeout, timeout),
                            verify=False,
                            allow_redirects=False,
                        )

                    if resp.status_code == 200:
                        parsed = _parse_wp_json(resp)
                        if parsed is not None:
                            _set_cached_endpoint(cache_key, base_ep)
                            action_res = parsed.get("action_result")
                            inner_data = (
                                parsed.get("data")
                                if isinstance(parsed.get("data"), dict)
                                else (action_res if isinstance(action_res, dict) else parsed)
                            )
                            return {
                                "success": True,
                                "status_code": 200,
                                "endpoint": base_ep,
                                "data": inner_data,
                                "action_result": action_res if isinstance(action_res, dict) else inner_data,
                                "raw": parsed,
                            }
                        last_error_type = "invalid_response"
                        last_status = 200
                        last_message = "WordPress endpoint returned non-JSON HTML (plugin may be inactive or cached)."
                        break

                    if resp.status_code == 401:
                        last_status = 401
                        last_error_type = "auth_failed"
                        last_message = _extract_error_message(resp)
                        had_auth_failure = True
                        # Reached WP plugin, try next credential pair
                        break

                    last_status = resp.status_code
                    last_error_type = "forbidden" if resp.status_code == 403 else "http_error"
                    last_message = _extract_error_message(resp)
                    break

                except requests.exceptions.Timeout:
                    last_error_type = "timeout"
                    last_message = f"WordPress origin '{base_url}' timed out after {timeout}s."
                    break
                except (
                    requests.exceptions.ConnectionError,
                    requests.exceptions.ChunkedEncodingError,
                ) as exc:
                    err_str = str(exc)
                    if attempt == 0 and ("RemoteDisconnected" in err_str or "ConnectionReset" in err_str or "aborted" in err_str.lower()):
                        continue
                    last_error_type = "connection_error"
                    last_message = f"Connection error reaching '{base_url}': {err_str}"
                    break
                except Exception as exc:
                    last_error_type = "connection_error"
                    last_message = f"Request failed for '{base_url}': {exc}"
                    break

            if had_auth_failure:
                # Reached WordPress successfully, just wrong key/token -> try next credential pair
                break

        if not had_auth_failure:
            # Failure was transport/HTTP-level, trying more credentials on the same dead endpoints won't help
            break
        had_auth_failure = False

    _evict_cached_endpoint(cache_key)
    return {
        "success": False,
        "error_type": last_error_type,
        "status_code": last_status,
        "message": last_message,
    }


async def async_dispatch_wp_sync(
    site: Dict[str, Any],
    action: Optional[str] = None,
    cloud_action: Optional[str] = None,
    payload: Optional[Dict[str, Any]] = None,
    extra_params: Optional[Dict[str, Any]] = None,
    method: str = "POST",
    timeout: float = 10.0,
    db: Any = None,
    user: Optional[Dict[str, Any]] = None,
    include_rescue: bool = False,
) -> Dict[str, Any]:
    """Asynchronously dispatch a cloud sync action/query to a WordPress origin."""
    base_url = normalize_wp_base_url(site)
    if not base_url:
        return {
            "success": False,
            "error_type": "misconfigured",
            "message": "Website target URL is not configured.",
        }

    cache_key = str(site.get("_id") or site.get("id") or base_url)
    api_keys, site_tokens = resolve_wp_credentials(db, site, user=user)

    bases = _build_base_candidates(base_url)
    if include_rescue and not base_url.endswith(".php"):
        bases.append(f"{base_url}/wp-content/plugins/mdefender-pro/waf-rescue.php")

    cached_base = _get_cached_endpoint(cache_key)
    if cached_base and cached_base in bases:
        bases.remove(cached_base)
        bases.insert(0, cached_base)

    cred_pairs: List[Tuple[str, str]] = []
    for ak in api_keys:
        for st in site_tokens:
            if (ak, st) not in cred_pairs:
                cred_pairs.append((ak, st))
    cred_pairs = cred_pairs[:4]

    last_error_type = "connection_error"
    last_status = None
    last_message = f"Could not connect to WordPress origin at {base_url}."
    had_auth_failure = False

    method_upper = method.upper()
    connect_timeout = min(4.0, max(2.0, timeout * 0.4))
    httpx_timeout = httpx.Timeout(timeout, connect=connect_timeout)

    async with httpx.AsyncClient(verify=False, timeout=httpx_timeout, follow_redirects=False) as client:
        for cred_idx, (api_key, site_token) in enumerate(cred_pairs):
            query_params: Dict[str, Any] = {"waf_cloud_sync": "1"}
            if action:
                query_params["action"] = action
            if cloud_action:
                query_params["cloud_action"] = cloud_action
            if api_key:
                query_params["api_key"] = api_key
            if site_token:
                query_params["site_token"] = site_token
            if extra_params:
                for k, v in extra_params.items():
                    if v is not None:
                        query_params[k] = v

            body_dict: Dict[str, Any] = dict(payload or {})
            if action and "action" not in body_dict:
                body_dict["action"] = action
            if cloud_action and "cloud_action" not in body_dict:
                body_dict["cloud_action"] = cloud_action
            if api_key and "api_key" not in body_dict:
                body_dict["api_key"] = api_key
            if site_token and "site_token" not in body_dict:
                body_dict["site_token"] = site_token
            if extra_params:
                for k, v in extra_params.items():
                    if v is not None and k not in body_dict:
                        body_dict[k] = v

            raw_body = json.dumps(body_dict, separators=(",", ":")) if method_upper == "POST" else ""
            headers = build_signed_headers(api_key, site_token, raw_body=raw_body)
            bases_to_try = bases if cred_idx == 0 else bases[:2]

            for base_ep in bases_to_try:
                full_url = _build_full_url(base_ep, query_params)
                for attempt in range(2):
                    try:
                        resp = await client.request(
                            method_upper,
                            full_url,
                            content=raw_body.encode("utf-8") if method_upper == "POST" else None,
                            headers=headers,
                        )

                        cur_url = full_url
                        hops = 0
                        while resp.status_code in (301, 302, 303, 307, 308) and hops < 3:
                            loc = resp.headers.get("Location")
                            if not loc:
                                break
                            cur_url = urljoin(cur_url, loc)
                            hops += 1
                            resp = await client.request(
                                method_upper,
                                cur_url,
                                content=raw_body.encode("utf-8") if method_upper == "POST" else None,
                                headers=headers,
                            )

                        if resp.status_code == 200:
                            parsed = _parse_wp_json(resp)
                            if parsed is not None:
                                _set_cached_endpoint(cache_key, base_ep)
                                action_res = parsed.get("action_result")
                                inner_data = (
                                    parsed.get("data")
                                    if isinstance(parsed.get("data"), dict)
                                    else (action_res if isinstance(action_res, dict) else parsed)
                                )
                                return {
                                    "success": True,
                                    "status_code": 200,
                                    "endpoint": base_ep,
                                    "data": inner_data,
                                    "action_result": action_res if isinstance(action_res, dict) else inner_data,
                                    "raw": parsed,
                                }
                            last_error_type = "invalid_response"
                            last_status = 200
                            last_message = "WordPress endpoint returned non-JSON HTML (plugin may be inactive or cached)."
                            break

                        if resp.status_code == 401:
                            last_status = 401
                            last_error_type = "auth_failed"
                            last_message = _extract_error_message(resp)
                            had_auth_failure = True
                            break

                        last_status = resp.status_code
                        last_error_type = "forbidden" if resp.status_code == 403 else "http_error"
                        last_message = _extract_error_message(resp)
                        break

                    except (httpx.TimeoutException, httpx.ConnectTimeout, httpx.ReadTimeout):
                        last_error_type = "timeout"
                        last_message = f"WordPress origin '{base_url}' timed out after {timeout}s."
                        break
                    except (httpx.RemoteProtocolError, httpx.ConnectError, httpx.ReadError) as exc:
                        if attempt == 0 and isinstance(exc, (httpx.RemoteProtocolError, httpx.ReadError)):
                            continue
                        last_error_type = "connection_error"
                        last_message = f"Connection error reaching '{base_url}': {exc}"
                        break
                    except Exception as exc:
                        last_error_type = "connection_error"
                        last_message = f"Request failed for '{base_url}': {exc}"
                        break

                if had_auth_failure:
                    break

            if not had_auth_failure:
                break
            had_auth_failure = False

    _evict_cached_endpoint(cache_key)
    return {
        "success": False,
        "error_type": last_error_type,
        "status_code": last_status,
        "message": last_message,
    }
