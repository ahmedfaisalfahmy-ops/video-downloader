#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
منزّل الفيديوهات — عامل جيت هاب أكشنز.

بيقرا الطلبات من صندوق ntfy، بينفّذها بـ yt-dlp، بيرفع الملف كـ release asset،
وبيكتب النتيجة في status.json و history.json.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WORK = ROOT / "work"
CFG = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
TOPIC = CFG["topic"]
REPO = os.environ.get("GITHUB_REPOSITORY") or CFG["repo"]
TOKEN = os.environ.get("GITHUB_TOKEN", "")
RUN_ID = os.environ.get("GITHUB_RUN_ID", "local")
NTFY = "https://ntfy.sh"
IN_URL = CFG.get("in_url") or (NTFY + "/" + TOPIC)
OUT_URL = CFG.get("out_url") or (NTFY + "/" + TOPIC + "-out")

STATUS = ROOT / "status.json"
HISTORY = ROOT / "history.json"
STATE = ROOT / "state.json"

LOOP_SECONDS = int(os.environ.get("VD_LOOP_SECONDS", str(5 * 3600 + 20 * 60)))
POLL_TIMEOUT = 20
HEARTBEAT_EVERY = 300
MAX_JOB_SECONDS = int(os.environ.get("VD_MAX_JOB_SECONDS", "2400"))


# ---------------------------------------------------------------- utilities
def now():
    return int(time.time())


def load(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def save(path, obj):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(path)


def log(msg):
    print("[%s] %s" % (time.strftime("%H:%M:%S"), msg), flush=True)


def git_commit(message):
    """Commit whatever changed and push, retrying on a rebase conflict."""
    subprocess.run(["git", "add", "-A"], cwd=ROOT, check=False,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    c = subprocess.run(["git", "commit", "-m", message], cwd=ROOT,
                       capture_output=True, text=True)
    if c.returncode != 0:
        return False
    for _ in range(4):
        subprocess.run(["git", "pull", "--rebase", "--autostash", "-q"], cwd=ROOT,
                       capture_output=True, text=True)
        p = subprocess.run(["git", "push", "-q"], cwd=ROOT, capture_output=True, text=True)
        if p.returncode == 0:
            return True
        log("push failed: %s" % (p.stderr or "").strip()[:200])
        time.sleep(4)
    return False


# ---------------------------------------------------------------- status
def read_status():
    st = load(STATUS, {})
    st.setdefault("jobs", {})
    return st


def write_status(st, commit=False, message=None):
    st["heartbeat"] = now()
    st["run"] = RUN_ID
    # prune: keep 40 newest jobs and drop finished ones older than 12h
    jobs = st.get("jobs", {})
    items = sorted(jobs.items(), key=lambda kv: kv[1].get("at", 0), reverse=True)[:40]
    keep = {}
    for k, v in items:
        if v.get("state") in ("done", "error") and now() - v.get("at", 0) > 12 * 3600:
            continue
        keep[k] = v
    st["jobs"] = keep
    save(STATUS, st)
    if commit:
        git_commit(message or "status: update")


def set_job(job_id, **fields):
    st = read_status()
    job = st["jobs"].get(job_id, {"id": job_id, "at": now()})
    job.update(fields)
    st["jobs"][job_id] = job
    write_status(st)
    return job


# ---------------------------------------------------------------- ntfy
def ntfy_poll(since_id, max_time=POLL_TIMEOUT):
    """Fetch new messages; returns (messages, last_id, http_code)."""
    url = "%s/json?poll=1&since=%s" % (IN_URL.rstrip("/"), urllib.parse.quote(str(since_id)))
    try:
        proc = subprocess.run(
            ["curl", "-s", "--max-time", str(max_time), "-w", "\n__HTTP__%{http_code}", url],
            capture_output=True, text=True, timeout=max_time + 25,
        )
        out = proc.stdout or ""
    except subprocess.TimeoutExpired:
        return [], since_id, "timeout"
    code = ""
    if "__HTTP__" in out:
        out, code = out.rsplit("__HTTP__", 1)
        code = code.strip()
    messages = []
    last = since_id
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if ev.get("event") != "message":
            continue
        last = ev.get("id") or last
        try:
            body = json.loads(ev.get("message") or "")
        except Exception:
            continue
        body["_ntfy_id"] = ev.get("id")
        body["_time"] = ev.get("time")
        messages.append(body)
    if code != "200":
        log("poll http %s: %s" % (code, (out or "")[:200].replace("\n", " ")))
    return messages, last, code


def ntfy_send(payload):
    try:
        req = urllib.request.Request(
            OUT_URL,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "text/plain; charset=utf-8"},
        )
        urllib.request.urlopen(req, timeout=15).read()
    except Exception as exc:  # publishing is a nice-to-have, never fatal
        log("ntfy send failed: %s" % exc)


# ---------------------------------------------------------------- yt-dlp
ARABIC_ERRORS = [
    (r"Sign in to confirm|bot|not a bot", "الموقع طلب تسجيل دخول من سيرفر جيت هاب، فمش عارف يجيبه. جرّب منصة تانية أو لينك تاني."),
    (r"Private video|This video is private|login required|requires authentication", "الفيديو خاص أو محتاج تسجيل دخول."),
    (r"Unsupported URL|is not a valid URL|No suitable", "اللينك ده مش مدعوم."),
    (r"Video unavailable|This video is not available|has been removed", "الفيديو مش متاح (متمسوح أو محجوب)."),
    (r"HTTP Error 404|Not Found", "اللينك مش موجود (404)."),
    (r"HTTP Error 403|Forbidden", "الموقع رافض الطلب (403)."),
    (r"timed out|Timeout|Read timed out", "الموقع اتأخر في الرد، جرّب تاني."),
    (r"No space left|Disk quota", "مساحة السيرفر خلصت."),
    (r"Requested format is not available", "الجودة اللي اخترتها مش متاحة للفيديو ده، جرّب جودة تانية."),
]


def arabic_error(text):
    low = text or ""
    for pattern, message in ARABIC_ERRORS:
        if re.search(pattern, low, re.I):
            return message
    return "حصل خطأ وأحنا بنحمّل الفيديو."


def run(cmd, timeout, cwd=None):
    log("run: %s" % " ".join(cmd[:8]))
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=cwd)


def ytdlp_base():
    return [
        "yt-dlp", "--no-warnings", "--no-mtime", "--no-progress",
        "--socket-timeout", "20", "--retries", "3", "--fragment-retries", "5",
        "--extractor-retries", "3",
        "--extractor-args", "youtube:player_client=default,tv,web_safari",
    ]


def probe(url):
    cmd = ytdlp_base() + ["-J", "--flat-playlist", url]
    proc = run(cmd, timeout=240)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "yt-dlp failed")[-1200:])
    return json.loads(proc.stdout)


def info_payload(data):
    if data.get("_type") == "playlist" or data.get("entries") is not None:
        entries = [e for e in (data.get("entries") or []) if e]
        return {
            "kind": "playlist",
            "title": data.get("title") or "قائمة تشغيل",
            "uploader": data.get("uploader") or data.get("channel") or "",
            "count": len(entries),
            "thumb": data.get("thumbnail") or "",
            "duration": sum(e.get("duration") or 0 for e in entries[:50]),
            "formats": [],
        }
    formats = []
    seen = set()
    for f in data.get("formats") or []:
        if f.get("vcodec") in (None, "none") and f.get("acodec") in (None, "none"):
            continue
        h = f.get("height")
        if not h or f.get("vcodec") in (None, "none"):
            continue
        if h in seen:
            continue
        seen.add(h)
        size = f.get("filesize") or f.get("filesize_approx") or 0
        formats.append({"h": h, "ext": f.get("ext") or "", "size": int(size or 0)})
    formats.sort(key=lambda x: -x["h"])
    return {
        "kind": "video",
        "title": data.get("title") or "",
        "uploader": data.get("uploader") or data.get("channel") or "",
        "duration": data.get("duration") or 0,
        "thumb": data.get("thumbnail") or "",
        "formats": formats[:10],
        "extractor": data.get("extractor_key") or "",
    }


def pick_output(outdir):
    files = [p for p in outdir.rglob("*") if p.is_file() and p.suffix.lower() in
             (".mp4", ".mkv", ".webm", ".mp3", ".m4a", ".mov", ".opus", ".ogg")]
    if not files:
        return None
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return files[0]


def safe_name(title, fallback):
    name = re.sub(r"[^\w\s\-().\[\]]+", " ", title or "", flags=re.UNICODE)
    name = re.sub(r"\s+", " ", name).strip(" .-_")
    name = name[:48].strip(" .-_")
    return name or fallback


def probe_codecs(path):
    proc = run(["ffprobe", "-v", "error", "-show_entries",
                "stream=codec_name,codec_type", "-show_entries", "format=duration",
                "-of", "json", str(path)], timeout=120)
    if proc.returncode != 0:
        return {}
    try:
        data = json.loads(proc.stdout or "{}")
    except Exception:
        return {}
    out = {"duration": 0.0, "video": "", "audio": ""}
    try:
        out["duration"] = float((data.get("format") or {}).get("duration") or 0)
    except Exception:
        pass
    for st in data.get("streams") or []:
        kind = st.get("codec_type")
        if kind in ("video", "audio") and not out.get(kind):
            out[kind] = st.get("codec_name") or ""
    return out


def ensure_h264(path, job_dir):
    """WhatsApp and older phones refuse vp9-in-mp4, so convert when needed."""
    meta = probe_codecs(path)
    video = meta.get("video") or ""
    if not video or video == "h264":
        return path
    if meta.get("duration", 0) > 1200:
        log("skipping transcode: %ss is too long" % int(meta["duration"]))
        return path
    out = job_dir / (path.stem + "-h264.mp4")
    proc = run(["ffmpeg", "-y", "-i", str(path), "-c:v", "libx264", "-preset", "veryfast",
                "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
                "-movflags", "+faststart", str(out)], timeout=1800)
    if proc.returncode == 0 and out.exists():
        path.unlink(missing_ok=True)
        return out
    log("transcode failed: %s" % (proc.stderr or "")[-400:])
    return path


def clean_time(value):
    digits = re.sub(r"\D", "", value or "")
    if len(digits) != 4:
        return None
    mm, ss = int(digits[:2]), int(digits[2:])
    if ss > 59:
        return None
    return "%02d:%02d" % (mm, ss)


def download(job, job_dir):
    url = job["url"]
    audio = bool(job.get("audio"))
    quality = str(job.get("quality") or "best")
    start = clean_time(job.get("start"))
    end = clean_time(job.get("end"))
    playlist = bool(job.get("playlist"))

    cmd = ytdlp_base() + ["-o", str(job_dir / "%(title).60s.%(ext)s")]
    if playlist:
        cmd += ["--yes-playlist", "--playlist-end", "20"]
    else:
        cmd += ["--no-playlist"]

    if audio:
        cmd += ["-x", "--audio-format", "mp3", "--audio-quality", "0"]
    else:
        if quality == "best" or not quality.isdigit():
            cmd += ["-f", "bv*+ba/b", "-S", "res:2160,vcodec:h264"]
        else:
            h = int(quality)
            cmd += ["-f", "bv*[height<=%d]+ba/b[height<=%d]/b" % (h, h), "-S", "vcodec:h264"]
        cmd += ["--merge-output-format", "mp4", "--remux-video", "mp4"]

    if start and end:
        cmd += ["--download-sections", "*%s-%s" % (start, end), "--force-keyframes-at-cuts"]

    cmd.append(url)
    proc = run(cmd, timeout=MAX_JOB_SECONDS)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "yt-dlp failed")[-1500:])

    out = pick_output(job_dir)
    if out is None:
        raise RuntimeError("no output file")
    if not audio and not playlist:
        out = ensure_h264(out, job_dir)
        wanted = safe_name(job.get("title") or "", "video") + out.suffix
        try:
            if out.name != wanted:
                out = out.rename(out.with_name(wanted))
        except Exception:
            pass
    if playlist:
        archive = shutil.make_archive(str(job_dir / "playlist"), "zip", root_dir=job_dir)
        out = Path(archive)
    return out


def upload_release(job_id, title, path, page_url):
    tag = "job-%s" % job_id
    notes = "منزّل الفيديوهات\n%s" % page_url
    proc = run(["gh", "release", "create", tag, str(path),
                "--title", (title or "فيديو")[:100], "--notes", notes, "--latest=false"],
               timeout=900)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "")
        if "already exists" in err.lower() or "already_exists" in err.lower():
            log("release %s already exists - reusing it" % tag)
        else:
            raise RuntimeError(err[-800:])
    name = urllib.parse.quote(path.name)
    return "https://github.com/%s/releases/download/%s/%s" % (REPO, tag, name)


def prune_releases():
    """Keep the 60 newest releases, drop anything older than 7 days."""
    proc = run(["gh", "release", "list", "--limit", "200", "--json", "tagName,createdAt"],
               timeout=180)
    if proc.returncode != 0:
        return
    try:
        items = json.loads(proc.stdout)
    except Exception:
        return
    items.sort(key=lambda x: x.get("createdAt") or "", reverse=True)
    cutoff = now() - 7 * 24 * 3600
    for i, item in enumerate(items):
        tag = item.get("tagName") or ""
        if not tag.startswith("job-"):
            continue
        created = item.get("createdAt") or ""
        try:
            ts = time.mktime(time.strptime(created[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone
        except Exception:
            ts = now()
        if i >= 60 or ts < cutoff:
            run(["gh", "release", "delete", tag, "--yes", "--cleanup-tag"], timeout=120)


def record_history(entry):
    hist = load(HISTORY, {"items": []})
    items = hist.get("items") or []
    items = [i for i in items if i.get("id") != entry.get("id")]
    items.insert(0, entry)
    hist["items"] = items[:200]
    save(HISTORY, hist)


# ---------------------------------------------------------------- jobs
def handle(job, deadline):
    job_id = str(job.get("id") or uuid.uuid4().hex)[:40]
    kind = job.get("kind")
    url = (job.get("url") or "").strip()
    if not re.match(r"^https?://[^\s/]+\.[^\s]+", url):
        set_job(job_id, kind=kind, state="error", at=now(), ended=now(),
                error="اللينك مش صحيح.")
        write_status(read_status(), commit=True, message="job %s: bad url" % job_id[:8])
        ntfy_send({"type": "job", "job": job_id, "kind": kind, "state": "error",
                   "error": "اللينك مش صحيح."})
        return

    step = "بنجيب بيانات الفيديو..." if kind == "info" else "بنحمّل الفيديو..."
    set_job(job_id, kind=kind, state="working", at=now(), started=now(), url=url, step=step)
    write_status(read_status(), commit=True, message="job %s: %s started" % (job_id[:8], kind))
    ntfy_send({"type": "job", "job": job_id, "kind": kind, "state": "working", "step": step})

    if kind == "info":
        try:
            payload = info_payload(probe(url))
            set_job(job_id, state="done", at=now(), ended=now(), **payload)
            write_status(read_status(), commit=True, message="job %s: info ready" % job_id[:8])
            ntfy_send({"type": "job", "job": job_id, "kind": "info", "state": "done",
                       "data": payload})
        except Exception as exc:
            log("info failed: %s" % exc)
            message = arabic_error(str(exc))
            set_job(job_id, state="error", at=now(), ended=now(), error=message)
            write_status(read_status(), commit=True, message="job %s: info failed" % job_id[:8])
            ntfy_send({"type": "job", "job": job_id, "kind": "info", "state": "error",
                       "error": message})
        return

    job_dir = WORK / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    started = now()
    try:
        set_job(job_id, step="بنحمّل الفيديو...", quality=job.get("quality"),
                audio=bool(job.get("audio")), start=job.get("start"), end=job.get("end"))
        write_status(read_status())
        ntfy_send({"type": "job", "job": job_id, "kind": "dl", "state": "working",
                   "step": "بنحمّل الفيديو..."})
        path = download(job, job_dir)
        size = path.stat().st_size
        set_job(job_id, step="بنرفع الملف...")
        write_status(read_status(), commit=True, message="job %s: uploading" % job_id[:8])
        ntfy_send({"type": "job", "job": job_id, "kind": "dl", "state": "working",
                   "step": "بنرفع الملف..."})
        link = upload_release(job_id, job.get("title") or path.stem, path, url)
        took = now() - started
        title = job.get("title") or path.stem
        set_job(job_id, state="done", at=now(), ended=now(), title=title,
                file={"name": path.name, "size": size, "url": link}, took=took,
                step="", thumb=job.get("thumb") or "")
        write_status(read_status(), commit=True, message="job %s: done (%d KB)" % (job_id[:8], size // 1024))
        record_history({
            "id": job_id, "title": title, "page": url, "thumb": job.get("thumb") or "",
            "size": size, "url": link, "name": path.name, "took": took,
            "quality": job.get("quality") or "best", "audio": bool(job.get("audio")),
            "at": now(),
        })
        git_commit("history: %s" % title[:60])
        ntfy_send({"type": "job", "job": job_id, "kind": "dl", "state": "done",
                   "title": title, "took": took, "thumb": job.get("thumb") or "",
                   "file": {"name": path.name, "size": size, "url": link}})
        prune_releases()
    except subprocess.TimeoutExpired:
        message = "التحميل خد وقت أطول من المسموح. جرّب مقطع أقصر."
        set_job(job_id, state="error", at=now(), ended=now(), error=message)
        write_status(read_status(), commit=True, message="job %s: timeout" % job_id[:8])
        ntfy_send({"type": "job", "job": job_id, "kind": "dl", "state": "error", "error": message})
    except Exception as exc:
        log("download failed: %s" % exc)
        message = arabic_error(str(exc))
        set_job(job_id, state="error", at=now(), ended=now(), error=message)
        write_status(read_status(), commit=True, message="job %s: failed" % job_id[:8])
        ntfy_send({"type": "job", "job": job_id, "kind": "dl", "state": "error", "error": message})
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)


def main():
    WORK.mkdir(exist_ok=True)
    state = load(STATE, {"since": "all", "processed": []})
    processed = set(state.get("processed") or [])
    since = state.get("since") or "all"

    started = now()
    deadline = started + LOOP_SECONDS
    log("listener up: topic=%s run=%s loop=%ss" % (TOPIC, RUN_ID, LOOP_SECONDS))
    write_status(read_status(), commit=True, message="listener: up (%s)" % RUN_ID)
    ntfy_send({"type": "boot", "run": RUN_ID, "loop": LOOP_SECONDS, "at": now()})

    last_hb = now()
    while now() < deadline:
        messages, new_since, code = ntfy_poll(since)
        if code not in ("200",):
            time.sleep(20)
            continue
        if new_since != since:
            since = new_since
            state["since"] = since
            save(STATE, state)
        if not messages:
            time.sleep(6)
        for msg in messages:
            mid = msg.get("_ntfy_id")
            if not mid or mid in processed:
                continue
            if deadline - now() < 25 * 60:
                log("not enough time left for another job - leaving it for the next listener")
                return
            log("job %s: %s %s" % (mid, msg.get("kind"), msg.get("url")))
            try:
                handle(msg, deadline)
            except Exception as exc:
                log("job crashed: %s" % exc)
            processed.add(mid)
            state["processed"] = list(processed)[-500:]
            state["since"] = since
            save(STATE, state)
            git_commit("state: processed %s" % mid)
        if now() - last_hb >= HEARTBEAT_EVERY:
            write_status(read_status(), commit=True, message="listener: heartbeat")
            ntfy_send({"type": "hb", "run": RUN_ID, "at": now()})
            last_hb = now()

    log("loop finished, handing over")


if __name__ == "__main__":
    main()
