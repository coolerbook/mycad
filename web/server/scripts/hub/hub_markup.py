#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Sends a MCView markup to a design review hub as a comment, and reads its thread back.

usage: hub_markup.py CONFIG REQUEST.json   (prints one JSON object; {"error": ...} and exit 1 when refused)

CONFIG is private to the machine and not part of this repository:
  {"viewer": "https://example.com/mcview/",
   "projects": [{"folder": "lamp", "name": "Lamp", "api": "https://hub.example.com/Lamp", "key": "Lamp"}],
   "keys_file": "~/.config/mycad/hub-keys.json"}          {"Lamp": {"key": "..."}}
A design belongs to the project whose folder holds it (the longest match). A project may give "roles"
({"ME": "mechanical"}) when its space ids are not the roles in lower case.

REQUEST: {"op": "targets"|"send"|"reply"|"resolve"|"thread", "file": "lamp/cad/x.step", ...}
Only send, reply and resolve write to the hub. Standard library only, Python 3.9.
"""
import base64
import datetime
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

MAX_PICTURE = 1400 * 1024  # the hub takes 1.5 MB a file
TIMEOUT = 25


class Refused(Exception):
    pass


def read_json(path, what):
    try:
        with open(os.path.expanduser(path)) as f:
            return json.load(f)
    except FileNotFoundError:
        raise Refused(what + " is not set up on this server")
    except ValueError:
        raise Refused(what + " is not valid JSON")


def project_of(cfg, file):
    best = None
    for p in cfg.get("projects", []):
        folder = p["folder"].strip("/")
        if file.startswith(folder + "/") and (best is None or len(folder) > len(best["folder"].strip("/"))):
            best = p
    return best


class Hub:
    def __init__(self, cfg, project):
        keys = read_json(cfg.get("keys_file", "~/.config/mycad/hub-keys.json"), "The review hub key")
        entry = keys.get(project.get("key", project["name"]))
        self.key = entry.get("key") if isinstance(entry, dict) else entry
        if not self.key:
            raise Refused("No review hub key for " + project["name"])
        self.api = project["api"].rstrip("/")

    def call(self, tool, args, writes=False):
        req = urllib.request.Request(
            self.api + "/api/agent/" + tool,
            data=json.dumps(args).encode(),
            headers={"content-type": "application/json", "authorization": "Bearer " + self.key, "user-agent": "mycad-markup/1"},
        )
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            try:
                why = json.load(e).get("error")
            except Exception:
                why = None
            raise Refused("Review hub: " + (why or "error %d" % e.code))
        except (OSError, ValueError):
            # a write may have arrived although the answer did not
            raise Refused("The review hub did not answer" + (": look there before sending again, it may have arrived" if writes else ""))


def targets(cfg, req):
    p = project_of(cfg, req["file"])
    if not p:
        return {"project": None, "spaces": []}
    out = []
    for s in Hub(cfg, p).call("list_spaces", {})["spaces"]:
        if "comment" not in s.get("can", []):
            continue
        # released version: its reviewers see it. Only a draft: just the space's contributors do.
        version = s.get("latest") or ("draft" if s.get("draft") else None)
        out.append({"id": s.get("id") or "", "name": s.get("name") or p["name"], "version": version, "restricted": bool(s.get("restricted"))})
    roles = p.get("roles", {})
    return {"project": p["name"], "spaces": out, "roles": {r: roles.get(r, r.lower()) for r in ("PRD", "ID", "ME", "EE", "SW", "SCM")}}


def picture(path):
    """the picture as the hub takes it: PNG as it is, or a smaller JPEG when it is too big"""
    if os.path.getsize(path) <= MAX_PICTURE:
        with open(path, "rb") as f:
            return "markup.png", f.read()
    for width in (1600, 1200, 900):
        fd, tmp = tempfile.mkstemp(suffix=".jpg")
        os.close(fd)
        try:
            subprocess.run(["/usr/bin/sips", "-s", "format", "jpeg", "-s", "formatOptions", "80", "-Z", str(width), path, "--out", tmp],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            if 0 < os.path.getsize(tmp) <= MAX_PICTURE:
                with open(tmp, "rb") as f:
                    return "markup.jpg", f.read()
        except (OSError, subprocess.SubprocessError):
            break
        finally:
            os.unlink(tmp)
    raise Refused("The picture is too big for the review hub")


def send(cfg, req):
    m, p = req["markup"], project_of(cfg, req["file"])
    if not p:
        raise Refused("This design is in no review hub project")
    target = m.get("target") or {}
    link = cfg.get("viewer", "").rstrip("/") + "/?" + urllib.parse.urlencode({"file": req["file"], "markup": m["id"]}) if cfg.get("viewer") else ""
    name = "MitCad comment " + m["native"]["id"] if m.get("native") else "Markup %d" % m["n"]
    tail = "\n\n%s on %s%s" % (name, os.path.basename(req["file"]), ", part " + target["bodyName"] if target.get("bodyName") else "")
    made = m.get("stamp", {}).get("mtimeMs")
    if req.get("design_version"):
        tail += "\nCAD version: " + req["design_version"]
    elif made:
        tail += "\nCAD file saved: " + datetime.datetime.fromtimestamp(made / 1000).strftime("%-d %b %Y")
    if link:
        tail += "\nOpen in MCView (needs MCView access): " + link
    text = m.get("text") or "See the picture."
    if len(text) + len(tail) > 4000:
        raise Refused("The note is too long for the review hub: shorten it to %d characters" % (4000 - len(tail)))
    args = {"space": req["space"], "version": req["version"], "body": text + tail}
    if req.get("picture"):
        name, data = picture(req["picture"])
        args["files"] = [{"name": name, "base64": base64.b64encode(data).decode()}]
    d = Hub(cfg, p).call("post_comment", args, writes=True)
    return {"project": p["name"], "space": req["space"], "version": d["version"], "comment": d["id"], "url": d["page_url"], "status": "open"}


def linked(cfg, req):
    p = next((x for x in cfg.get("projects", []) if x["name"] == req["hub"]["project"]), None)
    if not p:
        raise Refused("Review hub project %s is no longer set up" % req["hub"]["project"])
    return Hub(cfg, p), req["hub"]


def reply(cfg, req):
    hub, h = linked(cfg, req)
    return {"id": hub.call("post_comment", {"space": h["space"], "reply_to": h["comment"], "body": req["text"]}, writes=True)["id"]}


def resolve(cfg, req):
    hub, h = linked(cfg, req)
    return {"status": hub.call("resolve_comment", {"space": h["space"], "id": h["comment"], "resolved": bool(req["resolved"])}, writes=True)["status"]}


def ms(iso):
    try:
        return int(datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)
    except (ValueError, AttributeError):
        return 0


def thread(cfg, req):
    hub, h = linked(cfg, req)
    t = hub.call("get_thread", {"id": h["comment"]})
    return {"status": t.get("status") or "open", "resolved_by": t.get("resolved_by") or "", "reason": t.get("reason") or "",
            "replies": [{"id": r["id"], "author": r.get("by") or "", "text": r.get("text") or "", "created": ms(r.get("at")),
                         "files": len(r.get("files") or [])} for r in t.get("replies", [])]}


def main():
    try:
        cfg, req = read_json(sys.argv[1], "The review hub"), read_json(sys.argv[2], "The request")
        out = {"targets": targets, "send": send, "reply": reply, "resolve": resolve, "thread": thread}[req["op"]](cfg, req)
    except Refused as e:
        print(json.dumps({"error": str(e)}))
        return 1
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
