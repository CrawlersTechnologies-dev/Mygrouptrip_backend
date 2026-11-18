# server.py — supervisor-compatible launcher that hands off to the Node.js
# backend. This file exists only because supervisor's `backend` program is
# hardcoded to `uvicorn server:app`; on import we exec node in-place so no
# Python process ever runs the API. All application code lives in TypeScript
# under this same directory (see package.json, src/, prisma/).
import os
import sys

BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
os.chdir(BACKEND_DIR)

# Replace this Python interpreter with the Node dev server. tsx watches the
# TS sources so edits reload without supervisor intervention.
os.execvp("yarn", ["yarn", "dev"])
