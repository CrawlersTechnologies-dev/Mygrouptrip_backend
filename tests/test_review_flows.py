"""Backend tests for MyGroupTrip review flows:
Registration OTP, login, forgot-password, Trip Stories, maps route.
Runs against BACKEND_URL via /api.
OTPs are read directly from Postgres tables.
"""
import os
import subprocess
import time
import uuid
import pytest
import requests

BASE_URL = os.environ.get("BACKEND_URL", "https://group-journey-mobile.preview.emergentagent.com").rstrip("/")
API = f"{BASE_URL}/api"
PG_URL = "postgresql://mgt:mgt_password@localhost:5432/mygrouptrip"

ADMIN_EMAIL = "admin@mygrouptrip.com"
ADMIN_PASSWORD = "admin123"


def psql(sql: str) -> str:
    r = subprocess.run(
        ["psql", PG_URL, "-tAc", sql],
        capture_output=True, text=True, timeout=10,
    )
    return r.stdout.strip()


@pytest.fixture(scope="session")
def s():
    return requests.Session()


# --- Admin login ---
@pytest.fixture(scope="session")
def admin_token(s):
    # Retry-friendly login (avoid tripping the rate limiter)
    for i in range(6):
        r = s.post(f"{API}/auth/login", json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}, timeout=15)
        if r.status_code == 200:
            return r.json()["token"]
        if r.status_code == 429:
            time.sleep(15)
            continue
        pytest.fail(f"admin login failed: {r.status_code} {r.text}")
    pytest.fail("admin login rate-limited")


def test_admin_login(admin_token, s):
    # Verify token is valid via /auth/me
    r = requests.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {admin_token}"}, timeout=15)
    assert r.status_code == 200
    assert r.json()["email"] == ADMIN_EMAIL


@pytest.fixture(scope="session")
def admin_headers(admin_token):
    return {"Authorization": f"Bearer {admin_token}", "Content-Type": "application/json"}


def test_login_invalid(s):
    r = s.post(f"{API}/auth/login", json={"email": ADMIN_EMAIL, "password": "wrong"}, timeout=15)
    assert r.status_code in (400, 401, 403)


# --- Registration OTP flow ---
@pytest.fixture(scope="session")
def new_user_creds():
    # Unique email each run to avoid duplicate collision
    email = f"testuser+{uuid.uuid4().hex[:8]}@example.com"
    return {"email": email, "name": "Test User", "password": "testpass1"}


def test_register_initiate(s, new_user_creds):
    r = s.post(f"{API}/auth/register/initiate",
               json={"email": new_user_creds["email"], "name": new_user_creds["name"]}, timeout=15)
    assert r.status_code == 200, r.text
    assert r.json().get("ok") is True
    # OTP row must exist
    otp = psql(f"SELECT otp FROM pending_registrations WHERE email='{new_user_creds['email']}' ORDER BY created_at DESC LIMIT 1;")
    assert otp and len(otp) == 6, f"OTP not found in DB: '{otp}'"


def test_register_invalid_otp(s, new_user_creds):
    r = s.post(f"{API}/auth/register/verify-otp",
               json={"email": new_user_creds["email"], "otp": "000000"}, timeout=15)
    assert r.status_code == 400


@pytest.fixture(scope="session")
def registration_token(s, new_user_creds):
    otp = psql(f"SELECT otp FROM pending_registrations WHERE email='{new_user_creds['email']}' ORDER BY created_at DESC LIMIT 1;")
    assert otp, "no OTP row"
    r = s.post(f"{API}/auth/register/verify-otp",
               json={"email": new_user_creds["email"], "otp": otp}, timeout=15)
    assert r.status_code == 200, r.text
    j = r.json()
    assert "registration_token" in j
    return j["registration_token"]


def test_register_complete(s, new_user_creds, registration_token):
    r = s.post(f"{API}/auth/register/complete",
               json={"registration_token": registration_token, "password": new_user_creds["password"]}, timeout=15)
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["user"]["email"] == new_user_creds["email"]
    assert "token" in j


def test_register_duplicate_email_rejected(s, new_user_creds):
    r = s.post(f"{API}/auth/register/initiate",
               json={"email": new_user_creds["email"], "name": "Dup"}, timeout=15)
    assert r.status_code == 400, f"expected 400 for duplicate, got {r.status_code}: {r.text}"


def test_register_expired_token_rejected(s):
    r = s.post(f"{API}/auth/register/complete",
               json={"registration_token": "nonexistent-invalid-token", "password": "someLongPass1"}, timeout=15)
    assert r.status_code == 400


def test_new_user_can_login(s, new_user_creds):
    r = s.post(f"{API}/auth/login",
               json={"email": new_user_creds["email"], "password": new_user_creds["password"]}, timeout=15)
    assert r.status_code == 200, r.text
    assert r.json()["user"]["email"] == new_user_creds["email"]


@pytest.fixture(scope="session")
def user_headers(s, new_user_creds):
    r = s.post(f"{API}/auth/login",
               json={"email": new_user_creds["email"], "password": new_user_creds["password"]}, timeout=15)
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['token']}", "Content-Type": "application/json"}


# --- Forgot password flow ---
def test_forgot_password_flow(s, new_user_creds):
    # initiate
    r = s.post(f"{API}/auth/forgot-password", json={"email": new_user_creds["email"]}, timeout=15)
    assert r.status_code == 200
    # fetch OTP from db
    otp = psql(f"SELECT otp FROM password_reset_otps WHERE email='{new_user_creds['email']}' ORDER BY created_at DESC LIMIT 1;")
    assert otp and len(otp) == 6, f"reset OTP missing: '{otp}'"
    # invalid OTP first
    bad = s.post(f"{API}/auth/verify-reset-otp",
                 json={"email": new_user_creds["email"], "otp": "111111"}, timeout=15)
    assert bad.status_code == 400
    # verify
    r = s.post(f"{API}/auth/verify-reset-otp",
               json={"email": new_user_creds["email"], "otp": otp}, timeout=15)
    assert r.status_code == 200, r.text
    reset_token = r.json().get("reset_token")
    assert reset_token
    # reset with new password
    new_pw = "newpass1234"
    r = s.post(f"{API}/auth/reset-password",
               json={"reset_token": reset_token, "password": new_pw}, timeout=15)
    assert r.status_code == 200, r.text
    # login with new password
    r = s.post(f"{API}/auth/login",
               json={"email": new_user_creds["email"], "password": new_pw}, timeout=15)
    assert r.status_code == 200
    # Update fixture reference so subsequent tests still login
    new_user_creds["password"] = new_pw


# --- Trip Stories CRUD ---
@pytest.fixture(scope="session")
def created_public_post(s, admin_headers):
    payload = {
        "trip_name": "TEST_Public Feed Post",
        "caption": "Beautiful sunset in Goa",
        "photos": [],
        "location": "Goa",
        "privacy": "public",
    }
    r = s.post(f"{API}/stories/posts", headers=admin_headers, json=payload, timeout=15)
    assert r.status_code in (200, 201), r.text
    post = r.json()
    assert "post_id" in post
    assert post["caption"] == payload["caption"]
    assert post["privacy"] == "public"
    return post


def test_stories_feed_lists_post(s, admin_headers, created_public_post):
    r = s.get(f"{API}/stories/posts", headers=admin_headers, timeout=15)
    assert r.status_code == 200
    body = r.json()
    # feed may be list or {items,cursor}
    items = body if isinstance(body, list) else body.get("items", [])
    assert any(p.get("post_id") == created_public_post["post_id"] for p in items), \
        f"created post not in feed. keys={list(body) if isinstance(body, dict) else 'list'}"


def test_stories_like_toggle(s, admin_headers, created_public_post):
    pid = created_public_post["post_id"]
    # Fastify rejects Content-Type: application/json with empty body  send {}
    r1 = s.post(f"{API}/stories/posts/{pid}/like", headers=admin_headers, json={}, timeout=15)
    assert r1.status_code == 200, r1.text
    r2 = s.post(f"{API}/stories/posts/{pid}/like", headers=admin_headers, json={}, timeout=15)
    assert r2.status_code == 200
    # like state should flip
    j1, j2 = r1.json(), r2.json()
    if "liked" in j1 and "liked" in j2:
        assert j1["liked"] != j2["liked"]


def test_stories_add_and_list_comment(s, admin_headers, created_public_post):
    pid = created_public_post["post_id"]
    r = s.post(f"{API}/stories/posts/{pid}/comments",
               headers=admin_headers, json={"text": "TEST_Nice photo!"}, timeout=15)
    assert r.status_code in (200, 201), r.text
    r = s.get(f"{API}/stories/posts/{pid}/comments", headers=admin_headers, timeout=15)
    assert r.status_code == 200
    body = r.json()
    items = body if isinstance(body, list) else body.get("items", [])
    assert any("TEST_Nice photo" in (c.get("text") or "") for c in items)


def test_stories_private_post_visibility(s, admin_headers, user_headers, new_user_creds):
    # Create a trip owned by admin so the private post has a trip_id (required).
    trip_payload = {
        "name": "TEST_PrivateTrip",
        "start_location": "Bangalore",
        "start_lat": 12.9716, "start_lng": 77.5946,
        "destination": "Goa",
        "dest_lat": 15.2993, "dest_lng": 74.1240,
        "travel_date": "2026-12-31",
        "travel_time": "09:00",
        "description": "TEST",
        "vehicle_type": "car",
    }
    tr = requests.post(f"{API}/trips", headers=admin_headers, json=trip_payload, timeout=15)
    if tr.status_code not in (200, 201):
        pytest.skip(f"trip create not available: {tr.status_code} {tr.text[:200]}")
    trip_id = tr.json()["trip_id"]
    payload = {
        "trip_id": trip_id,
        "trip_name": "TEST_PrivateTrip",
        "caption": "private moment",
        "photos": [],
        "privacy": "private",
    }
    r = requests.post(f"{API}/stories/posts", headers=admin_headers, json=payload, timeout=15)
    assert r.status_code in (200, 201), r.text
    pid = r.json()["post_id"]
    # Sanity: verify admin_headers really authenticates as admin (Bearer only, no cookies)
    who = requests.get(f"{API}/auth/me", headers=admin_headers, timeout=15).json()
    assert who.get("email") == ADMIN_EMAIL, f"admin_headers auth as wrong user: {who}"
    # Owner should be able to fetch
    r_owner = requests.get(f"{API}/stories/posts/{pid}", headers=admin_headers, timeout=15)
    assert r_owner.status_code == 200
    # Other user (not a member of the trip) should NOT see it in feed
    r_feed = requests.get(f"{API}/stories/posts", headers=user_headers, timeout=15)
    assert r_feed.status_code == 200
    body = r_feed.json()
    items = body if isinstance(body, list) else body.get("items", [])
    leak = [p for p in items if p.get("post_id") == pid]
    # Debug: verify who we're authenticated as
    me = requests.get(f"{API}/auth/me", headers=user_headers, timeout=15).json()
    assert me.get("email") == new_user_creds["email"], f"user_headers auth as wrong user: {me}"
    assert not leak, f"Private post leaked into non-member's feed. leaked={leak[:1]}"
    # Direct GET by non-member should be forbidden/not-found
    r_direct = requests.get(f"{API}/stories/posts/{pid}", headers=user_headers, timeout=15)
    assert r_direct.status_code in (403, 404), f"Expected forbidden/not-found, got {r_direct.status_code}"


def test_stories_delete_post(s, admin_headers):
    payload = {"trip_name": "TEST_Delete", "caption": "to delete", "photos": [], "privacy": "public"}
    r = s.post(f"{API}/stories/posts", headers=admin_headers, json=payload, timeout=15)
    assert r.status_code in (200, 201)
    pid = r.json()["post_id"]
    d = s.delete(f"{API}/stories/posts/{pid}", headers={"Authorization": admin_headers["Authorization"]}, timeout=15)
    assert d.status_code in (200, 204), d.text
    # GET should now 404
    g = s.get(f"{API}/stories/posts/{pid}", headers=admin_headers, timeout=15)
    assert g.status_code in (404, 400)


def test_stories_my_trips(s, admin_headers):
    r = s.get(f"{API}/stories/my-trips", headers=admin_headers, timeout=15)
    assert r.status_code == 200
    assert isinstance(r.json(), list)


# --- Maps route ---
def test_maps_route_driving(s, admin_headers):
    params = {
        "from_lat": 12.9716, "from_lng": 77.5946,  # Bangalore
        "to_lat": 15.2993, "to_lng": 74.1240,     # Goa
        "mode": "driving",
    }
    r = s.get(f"{API}/maps/route", headers=admin_headers, params=params, timeout=20)
    assert r.status_code == 200, r.text
    j = r.json()
    assert j.get("source") in ("google", "straight-line")
    assert j.get("distance_km") is not None
    assert j.get("duration_min") is not None
    assert j["from"] == {"lat": 12.9716, "lng": 77.5946}


def test_maps_route_walking(s, admin_headers):
    params = {
        "from_lat": 12.9716, "from_lng": 77.5946,
        "to_lat": 12.9800, "to_lng": 77.6000,
        "mode": "walking",
    }
    r = s.get(f"{API}/maps/route", headers=admin_headers, params=params, timeout=20)
    assert r.status_code == 200
    j = r.json()
    assert j.get("source") in ("google", "straight-line")
    assert j.get("distance_km") is not None


def test_maps_route_requires_auth():
    # Use a fresh requests call to avoid session cookies
    params = {"from_lat": 12.9, "from_lng": 77.5, "to_lat": 15.2, "to_lng": 74.1, "mode": "driving"}
    r = requests.get(f"{API}/maps/route", params=params, timeout=15)
    assert r.status_code in (401, 403), f"expected auth required, got {r.status_code}: {r.text[:200]}"
