"""Backend API smoke tests for MyGroupTrip Fastify backend (Google Maps upgrade)."""
import os
import time
import pytest
import requests

BASE_URL = os.environ.get("BACKEND_URL", "https://maps-upgrade.preview.emergentagent.com").rstrip("/")
API = f"{BASE_URL}/api"

EMAIL = "mapsqa@mygrouptrip.in"
PASSWORD = "Password123!"


@pytest.fixture(scope="session")
def token():
    r = requests.post(f"{API}/auth/login", json={"email": EMAIL, "password": PASSWORD}, timeout=15)
    assert r.status_code == 200, f"login failed: {r.status_code} {r.text}"
    data = r.json()
    assert "token" in data and isinstance(data["token"], str) and len(data["token"]) > 20
    assert data["user"]["email"] == EMAIL
    return data["token"]


@pytest.fixture(scope="session")
def auth_headers(token):
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


# --- auth ---
def test_login_success():
    r = requests.post(f"{API}/auth/login", json={"email": EMAIL, "password": PASSWORD}, timeout=15)
    assert r.status_code == 200
    j = r.json()
    assert j["user"]["email"] == EMAIL
    assert "token" in j


def test_login_invalid():
    r = requests.post(f"{API}/auth/login", json={"email": EMAIL, "password": "wrong"}, timeout=15)
    assert r.status_code in (400, 401, 403)


# --- trips list ---
def test_list_trips(auth_headers):
    r = requests.get(f"{API}/trips", headers=auth_headers, timeout=15)
    assert r.status_code == 200
    assert isinstance(r.json(), list)


# --- create trip + get by id ---
@pytest.fixture(scope="session")
def created_trip(auth_headers):
    payload = {
        "name": "TEST_MapsQA Bangalore-Goa",
        "start_location": "Bangalore, Karnataka, India",
        "destination": "Goa, India",
        "start_lat": 12.9716,
        "start_lng": 77.5946,
        "dest_lat": 15.2993,
        "dest_lng": 74.1240,
        "vehicle_type": "car",
        "travel_date": "2026-12-31",
        "travel_time": "09:00",
        "description": "Backend pytest created trip",
    }
    r = requests.post(f"{API}/trips", headers=auth_headers, json=payload, timeout=20)
    assert r.status_code in (200, 201), f"create trip failed: {r.status_code} {r.text}"
    trip = r.json()
    assert "trip_id" in trip
    assert trip["destination"].startswith("Goa") or "Goa" in trip["destination"]
    yield trip


def test_get_trip(auth_headers, created_trip):
    trip_id = created_trip["trip_id"]
    r = requests.get(f"{API}/trips/{trip_id}", headers=auth_headers, timeout=15)
    assert r.status_code == 200
    j = r.json()
    assert j["trip_id"] == trip_id


def test_trip_members(auth_headers, created_trip):
    trip_id = created_trip["trip_id"]
    r = requests.get(f"{API}/trips/{trip_id}/members", headers=auth_headers, timeout=15)
    assert r.status_code == 200
    members = r.json()
    assert isinstance(members, list)
    assert any(m.get("email") == EMAIL for m in members) or len(members) >= 1


def test_unauth_trip_fetch(created_trip):
    trip_id = created_trip["trip_id"]
    r = requests.get(f"{API}/trips/{trip_id}", timeout=10)
    assert r.status_code in (401, 403)
