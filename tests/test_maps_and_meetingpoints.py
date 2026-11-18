"""Tests for new features:
1) GET /api/maps/route proxy + cache
2) POST /api/trips/:trip_id/meeting-points allows type='ping' for non-leader
3) Non-leader still forbidden for type='meet' (non-ping)
"""
import os
import time
import uuid
import pytest
import requests

BASE_URL = os.environ.get("BACKEND_URL", "https://maps-upgrade.preview.emergentagent.com").rstrip("/")
API = f"{BASE_URL}/api"

LEADER_EMAIL = "mapsqa@mygrouptrip.in"
LEADER_PASSWORD = "Password123!"


def _login(email, password):
    r = requests.post(f"{API}/auth/login", json={"email": email, "password": password}, timeout=15)
    assert r.status_code == 200, f"login {email} failed: {r.status_code} {r.text}"
    return r.json()["token"], r.json()["user"]


def _register(email, password, name):
    r = requests.post(f"{API}/auth/register", json={"email": email, "password": password, "name": name}, timeout=15)
    if r.status_code in (200, 201):
        return r.json()["token"], r.json()["user"]
    # If already exists, try login
    return _login(email, password)


@pytest.fixture(scope="module")
def leader_ctx():
    tok, user = _login(LEADER_EMAIL, LEADER_PASSWORD)
    return {"token": tok, "user": user, "headers": {"Authorization": f"Bearer {tok}", "Content-Type": "application/json"}}


@pytest.fixture(scope="module")
def member_ctx():
    email = f"TEST_member_{uuid.uuid4().hex[:8]}@mygrouptrip.in"
    tok, user = _register(email, "Password123!", "TEST Member")
    return {"token": tok, "user": user, "email": email, "headers": {"Authorization": f"Bearer {tok}", "Content-Type": "application/json"}}


@pytest.fixture(scope="module")
def shared_trip(leader_ctx, member_ctx):
    # leader creates a trip
    payload = {
        "name": "TEST_MeetingPoint Trip",
        "start_location": "Bangalore, KA",
        "destination": "Goa, IN",
        "start_lat": 12.9716, "start_lng": 77.5946,
        "dest_lat": 15.2993, "dest_lng": 74.1240,
        "vehicle_type": "car",
        "travel_date": "2026-12-31",
        "travel_time": "09:00",
        "description": "for meeting-point tests",
    }
    r = requests.post(f"{API}/trips", headers=leader_ctx["headers"], json=payload, timeout=20)
    assert r.status_code in (200, 201), r.text
    trip = r.json()
    invite = trip["invite_code"]
    # member joins
    r2 = requests.post(f"{API}/trips/join", headers=member_ctx["headers"], json={"invite_code": invite, "vehicle_type": "car"}, timeout=15)
    assert r2.status_code in (200, 201), r2.text
    return trip


# ---------------------- Maps /route ----------------------
class TestMapsRoute:
    def test_route_requires_auth(self):
        r = requests.get(
            f"{API}/maps/route",
            params={"from_lat": 12.9716, "from_lng": 77.5946, "to_lat": 15.2993, "to_lng": 74.1240},
            timeout=15,
        )
        assert r.status_code in (401, 403)

    def test_route_first_call_no_cache(self, leader_ctx):
        # Use unique coords to guarantee empty cache
        params = {
            "from_lat": 12.9716 + 0.0001,
            "from_lng": 77.5946 + 0.0001,
            "to_lat": 15.2993 + 0.0001,
            "to_lng": 74.1240 + 0.0001,
        }
        r = requests.get(f"{API}/maps/route", params=params, headers=leader_ctx["headers"], timeout=20)
        assert r.status_code == 200, r.text
        data = r.json()
        # required fields
        assert "distance_km" in data
        assert "duration_min" in data
        assert "source" in data and data["source"] in ("google", "straight-line")
        assert "cache_hit" in data and data["cache_hit"] is False
        # distance sanity: ~560 km bangalore-goa; allow wide range
        assert isinstance(data["distance_km"], (int, float))
        assert 100 < data["distance_km"] < 2000

        # Second identical call -> cache hit
        r2 = requests.get(f"{API}/maps/route", params=params, headers=leader_ctx["headers"], timeout=20)
        assert r2.status_code == 200, r2.text
        d2 = r2.json()
        assert d2["cache_hit"] is True
        assert d2["distance_km"] == data["distance_km"]
        assert d2["source"] == data["source"]

    def test_route_invalid_coords(self, leader_ctx):
        r = requests.get(
            f"{API}/maps/route",
            params={"from_lat": "abc", "from_lng": 77.5, "to_lat": 15.2, "to_lng": 74.1},
            headers=leader_ctx["headers"],
            timeout=10,
        )
        assert r.status_code in (400, 422, 500)


# ---------------------- Meeting Points ----------------------
class TestMeetingPointsPing:
    def test_non_leader_can_ping(self, member_ctx, shared_trip):
        trip_id = shared_trip["trip_id"]
        payload = {
            "name": "TEST Ping Cafe",
            "type": "ping",
            "lat": 13.5,
            "lng": 76.5,
            "address": "MG Road, Bangalore",
            "photo_url": "https://example.com/photo.jpg",
        }
        r = requests.post(f"{API}/trips/{trip_id}/meeting-points", headers=member_ctx["headers"], json=payload, timeout=15)
        assert r.status_code == 200, f"expected 200 got {r.status_code}: {r.text}"
        mp = r.json()
        assert mp["type"] == "ping"
        assert mp["name"] == payload["name"]
        assert mp["address"] == payload["address"]
        assert mp["photo_url"] == payload["photo_url"]
        assert "mp_id" in mp

        # Verify persistence via GET list
        r2 = requests.get(f"{API}/trips/{trip_id}/meeting-points", headers=member_ctx["headers"], timeout=15)
        assert r2.status_code == 200
        items = r2.json()
        found = [x for x in items if x.get("mp_id") == mp["mp_id"]]
        assert len(found) == 1
        assert found[0]["type"] == "ping"
        assert found[0]["address"] == payload["address"]
        assert found[0]["photo_url"] == payload["photo_url"]

    def test_non_leader_cannot_add_meet_type(self, member_ctx, shared_trip):
        trip_id = shared_trip["trip_id"]
        payload = {
            "name": "TEST Meet Spot",
            "type": "meet",
            "lat": 13.6,
            "lng": 76.6,
            "address": "Somewhere",
        }
        r = requests.post(f"{API}/trips/{trip_id}/meeting-points", headers=member_ctx["headers"], json=payload, timeout=15)
        assert r.status_code == 403, f"expected 403 for non-leader meet type, got {r.status_code}: {r.text}"

    def test_leader_can_add_meet_type(self, leader_ctx, shared_trip):
        trip_id = shared_trip["trip_id"]
        payload = {
            "name": "TEST Leader Meet Spot",
            "type": "meet",
            "lat": 13.7,
            "lng": 76.7,
            "address": "Leader address",
        }
        r = requests.post(f"{API}/trips/{trip_id}/meeting-points", headers=leader_ctx["headers"], json=payload, timeout=15)
        assert r.status_code == 200, r.text
        mp = r.json()
        assert mp["type"] == "meet"
        assert mp["address"] == "Leader address"
