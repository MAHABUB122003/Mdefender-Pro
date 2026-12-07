"""Unit tests for the unified WordPress Origin Sync Client."""

from unittest.mock import MagicMock, patch
import requests

from src.utils.wp_origin_client import (
    _ENDPOINT_CACHE,
    dispatch_wp_sync,
    is_local_mahabub_site,
    normalize_wp_base_url,
    resolve_wp_credentials,
)


def test_is_local_mahabub_site_never_matches_external_domains():
    assert is_local_mahabub_site({"url": "http://localhost/mahabub"}) is True
    assert is_local_mahabub_site({"url": "http://127.0.0.1/mahabub/"}) is True
    assert is_local_mahabub_site({"url": "https://mahabubur.shop"}) is False
    assert is_local_mahabub_site({"domain": "mahabubur.shop"}) is False
    assert is_local_mahabub_site({"url": "https://mahabub.com"}) is False


def test_normalize_wp_base_url():
    assert normalize_wp_base_url({"url": "https://mahabubur.shop/"}) == "https://mahabubur.shop"
    assert normalize_wp_base_url({"domain": "localhost/mahabub"}) == "http://localhost/mahabub"
    assert normalize_wp_base_url({"domain": "mahabubur.shop"}) == "https://mahabubur.shop"


def test_resolve_wp_credentials_includes_raw_token_wp_sites_and_owner_master_key():
    mock_db = MagicMock()
    mock_db.wordpress_sites.find_one.return_value = {
        "api_key": "wp_site_key_12345678",
        "site_token": "wp_raw_tok_12345678",
    }
    mock_db.users.find_one.return_value = {"api_key": "owner_master_key_1234"}

    site = {
        "_id": "site_1",
        "domain": "mahabubur.shop",
        "user_id": "user_1",
        "api_key": "isolated_site_key_1234",
        "wordpress_connection": {
            "site_token": "a" * 64,  # hashed
            "raw_site_token": "conn_raw_tok_12345678",
        },
    }
    keys, tokens = resolve_wp_credentials(mock_db, site)
    assert "isolated_site_key_1234" in keys
    assert "owner_master_key_1234" in keys
    assert tokens[0] == "conn_raw_tok_12345678"
    assert "wp_raw_tok_12345678" in tokens
    assert ("a" * 64) not in tokens


def test_dispatch_wp_sync_retries_on_401_and_301_and_connection_reset():
    _ENDPOINT_CACHE.clear()
    site = {
        "_id": "site_test_retry",
        "url": "https://example-wp.org",
        "api_key": "bad_key_1234567890",
        "site_token": "tok_1234567890123456",
    }
    user = {"api_key": "good_master_key_123456"}

    r401 = MagicMock(status_code=401, headers={})
    r401.json.return_value = {"success": False, "data": {"message": "Unauthorized"}}

    r301 = MagicMock(status_code=301, headers={"Location": "https://www.example-wp.org/"})
    r200 = MagicMock(status_code=200, headers={})
    r200.json.return_value = {"status": "success", "action_result": {"success": True, "ok": 1}}

    calls = []

    def fake_request(method, url, **kwargs):
        calls.append((method, url))
        if len(calls) == 1:
            raise requests.exceptions.ConnectionError("RemoteDisconnected('Remote end closed connection without response')")
        if len(calls) == 2:
            return r401
        if len(calls) == 3:
            return r301
        return r200

    with patch("src.utils.wp_origin_client.requests.request", side_effect=fake_request):
        res = dispatch_wp_sync(site, action="posthack_get_status", method="POST", timeout=5.0, user=user)

    assert res["success"] is True
    assert res["action_result"]["ok"] == 1
    assert calls[2][0] == "POST"
    assert calls[3][0] == "POST"
    assert calls[3][1].startswith("https://www.example-wp.org/")


def test_dispatch_wp_sync_deduplicates_failed_scheme_and_caches_read():
    from src.utils.wp_origin_client import _ORIGIN_COOLDOWN, _READ_CACHE, clear_origin_read_cache

    _ENDPOINT_CACHE.clear()
    _ORIGIN_COOLDOWN.clear()
    _READ_CACHE.clear()

    site = {
        "_id": "site_cooldown_test",
        "url": "https://reset-host.example.com",
        "api_key": "k_1234567890",
        "site_token": "t_1234567890",
    }

    calls = []

    def always_reset(method, url, **kwargs):
        calls.append((method, url))
        raise requests.exceptions.ConnectionError("ConnectionResetError(104, 'Connection reset by peer')")

    with patch("src.utils.wp_origin_client.requests.request", side_effect=always_reset):
        res1 = dispatch_wp_sync(site, action="get_logs", method="GET", timeout=5.0)
        count_after_first = len(calls)
        res2 = dispatch_wp_sync(site, action="get_logs", method="GET", timeout=5.0)

    assert res1["success"] is False
    # Max 2 retries on https + 2 on http = 4 instead of 12
    assert count_after_first <= 4
    # Second poll immediately short-circuits on cooldown without hitting the host again
    assert len(calls) == count_after_first
    assert res2.get("cooldown_active") is True
    clear_origin_read_cache(site["_id"])
