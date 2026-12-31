#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
pack.py —— 把一条 B站视频下载并打包成标准 video-pack。

输出目录结构（由调用方给出 out_dir，默认由 MCP 工具决定）：

    <out_dir>/<视频名称>-<BV号>-package/
      ├── video/<标题> [<BV号>].mp4        # 原视频（yt-dlp 的原始文件名）
      ├── audio/<同名>.m4a                 # 从视频直接抽的原音轨（AAC，无重编码）
      ├── frames/frame_0001.jpg …          # 每 2 秒 1 帧，1280×720
      ├── contact_sheet.jpg                # 每 N 秒缩略图 6×4 总览
      ├── transcript.txt / .srt / .json    # 本地 faster-whisper 转写（带时间戳）
      ├── bili_subtitle.txt                # B站 AI 字幕（有才写）
      ├── frames_index.csv
      ├── timeline.md
      ├── metadata.json
      └── README.md

下载用 yt-dlp（MCP 自己的 venv 里已装），登录信息来自同目录的 bili_credential.json，
临时导出 Netscape cookie 文件供 yt-dlp 使用，用完即删（0600 权限）。

用法：
    python pack.py --bvid BV1xxxxxxxxx --out-dir /path/to/dir \
        --job-id pk20261230060000-abcd --jobs-dir /path/tmp/packs \
        [--lang auto] [--model small] [--overwrite]
"""
import argparse
import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HOME = Path(os.environ.get("BILI_DUTY_HOME") or Path(__file__).resolve().parent)
CRED_FILE = HOME / "bili_credential.json"

# 与 asr.py 一致：模型走国内镜像、缓存放家目录、关掉 Xet
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HOME", str(HOME / ".hf-cache"))

BVID_RE = re.compile(r"^BV[0-9A-Za-z]{10}$")
FRAME_INTERVAL = 2.0
COOKIE_NAMES = {
    "sessdata": "SESSDATA",
    "bili_jct": "bili_jct",
    "buvid3": "buvid3",
    "dedeuserid": "DedeUserID",
}
_INVALID_MAP = {
    "/": "／", "\\": "＼", ":": "：", "*": "＊", "?": "？",
    '"': "＂", "<": "＜", ">": "＞", "|": "｜",
}


# ───────────────────────── 小工具 ─────────────────────────

def write_json_atomic(path: Path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def set_status(jobs_dir: Path, job_id: str, stage: str, message: str = ""):
    try:
        write_json_atomic(jobs_dir / (job_id + ".status.json"), {
            "state": "running", "stage": stage, "message": message,
            "updated_at": int(time.time()),
        })
    except Exception:
        pass


def sanitize_pack_title(title: str) -> str:
    """目录名用的标题：合并空白，非法字符换全角，去尾部点和空格。"""
    t = re.sub(r"\s+", " ", str(title or "")).strip()
    t = re.sub(r"[\x00-\x1f\x7f]", "", t)
    for bad, good in _INVALID_MAP.items():
        t = t.replace(bad, good)
    t = t.rstrip(". ")
    return (t or "video")[:120]


def run_cmd(cmd, timeout=900):
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if p.returncode != 0:
        err = p.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError("命令失败（exit %d）：%s … %s" % (p.returncode, " ".join(str(c) for c in cmd[:4]), err[-300:]))
    return p


def write_cookie_file() -> str:
    """把 bili_credential.json 导出成 Netscape cookies 文件（0600）。"""
    data = json.loads(CRED_FILE.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise RuntimeError("bili_credential.json 格式不对")
    fd, path = tempfile.mkstemp(prefix="bili-cookie-", suffix=".txt")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("# Netscape HTTP Cookie File\n")
            for key, name in COOKIE_NAMES.items():
                value = data.get(key)
                if value:
                    f.write(".bilibili.com\tTRUE\t/\tTRUE\t0\t%s\t%s\n" % (name, value))
        os.chmod(path, 0o600)
    except Exception:
        try:
            os.unlink(path)
        except Exception:
            pass
        raise
    return path


# ───────────────────────── yt-dlp ─────────────────────────

_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")


def _ydl_base_opts(cookie_file: str, **extra):
    opts = {
        "format": "bv*[ext=mp4]+ba[ext=m4a]/b",
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "cookiefile": cookie_file,
        "retries": 5,
        "extractor_retries": 5,
        "socket_timeout": 20,
        "http_headers": {"Referer": "https://www.bilibili.com/", "User-Agent": _UA},
    }
    opts.update(extra)
    return opts


def _first_entry(info):
    if not isinstance(info, dict):
        return info
    if info.get("entries"):
        for ent in info.get("entries") or []:
            if ent:
                return ent
    return info


def fetch_info_ytdlp(url: str, cookie_file: str, attempts: int = 5) -> dict:
    from yt_dlp import YoutubeDL
    last = None
    for i in range(attempts):
        try:
            with YoutubeDL(_ydl_base_opts(cookie_file, skip_download=True)) as ydl:
                return _first_entry(ydl.extract_info(url, download=False))
        except Exception as e:  # noqa: BLE001 - 网络抖动/SSL EOF 重试
            last = e
            if i + 1 < attempts:
                time.sleep(2 + i)
    raise RuntimeError("读取视频信息失败：%s" % last)


def download_video(url: str, cookie_file: str, video_dir: Path, attempts: int = 5):
    from yt_dlp import YoutubeDL
    last = None
    outtmpl = str(video_dir / "%(title)s [%(id)s].%(ext)s")
    for i in range(attempts):
        try:
            opts = _ydl_base_opts(
                cookie_file,
                outtmpl=outtmpl,
                paths={"home": str(video_dir), "temp": str(video_dir)},
                nopart=True,
            )
            with YoutubeDL(opts) as ydl:
                return _first_entry(ydl.extract_info(url, download=True))
        except Exception as e:  # noqa: BLE001
            last = e
            if i + 1 < attempts:
                time.sleep(2 + i)
    raise RuntimeError("视频下载失败：%s" % last)


# ───────────────────────── B站元数据 / 字幕 ─────────────────────────

def fetch_bilibili_meta(bvid: str):
    """返回 (info_dict | None, subtitle_dict | None, error_str)。失败不致命。"""
    if not CRED_FILE.exists():
        return None, None, "找不到 bili_credential.json"
    try:
        data = json.loads(CRED_FILE.read_text(encoding="utf-8"))
        from bilibili_api import Credential, video as bvideo
        cred = Credential(
            sessdata=data.get("sessdata", ""),
            bili_jct=data.get("bili_jct", ""),
            buvid3=data.get("buvid3") or "",
            dedeuserid=data.get("dedeuserid", ""),
        )

        async def fetch():
            v = bvideo.Video(bvid=bvid, credential=cred)
            info = await v.get_info()
            cid = info.get("cid", 0)
            if not cid and info.get("pages"):
                cid = info["pages"][0].get("cid", 0)
            subtitle = None
            if cid:
                try:
                    sl = await v.get_subtitle(cid=cid)
                    subs = sl.get("subtitles", []) or []
                    target = None
                    for s in subs:
                        if s.get("lan") in ("ai-zh", "zh-CN", "zh"):
                            target = s
                            break
                    if target is None and subs:
                        target = subs[0]
                    if target:
                        sub_url = target.get("subtitle_url", "")
                        if sub_url.startswith("//"):
                            sub_url = "https:" + sub_url
                        if sub_url:
                            import aiohttp
                            async with aiohttp.ClientSession() as session:
                                async with session.get(sub_url) as resp:
                                    sub_data = await resp.json()
                            texts = [item.get("content", "") for item in sub_data.get("body", [])]
                            subtitle = {
                                "language": target.get("lan_doc", ""),
                                "segments": len(texts),
                                "text": "\n".join(texts),
                            }
                except Exception:
                    subtitle = None
            return info, subtitle

        info, subtitle = asyncio.run(fetch())
        return info, subtitle, ""
    except Exception as e:  # noqa: BLE001
        return None, None, str(e)


# ───────────────────────── 音视频处理 ─────────────────────────

def probe_video(path: Path) -> dict:
    try:
        out = subprocess.check_output([
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height,r_frame_rate,codec_name:format=duration,size",
            "-of", "json", str(path)])
        j = json.loads(out)
        s = (j.get("streams") or [{}])[0]
        num, den = (s.get("r_frame_rate") or "0/1").split("/")
        fps = round(float(num) / float(den), 2) if float(den) else 0
        fmt = j.get("format") or {}
        return {
            "width": s.get("width"),
            "height": s.get("height"),
            "fps": fps,
            "video_codec": s.get("codec_name"),
            "duration_sec": round(float(fmt.get("duration") or 0), 2),
            "size_bytes": int(fmt.get("size") or 0),
        }
    except Exception:
        return {}


def extract_audio(video: Path, audio_dir: Path, stem: str) -> Path:
    audio_dir.mkdir(parents=True, exist_ok=True)
    out = audio_dir / (stem + ".m4a")
    try:
        run_cmd(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(video), "-vn", "-c:a", "copy", str(out)])
    except Exception:
        # 源音频不是 AAC 时退回重编码
        run_cmd(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(video), "-vn", "-c:a", "aac", "-b:a", "192k", str(out)])
    return out


def extract_frames(video: Path, frames_dir: Path, duration: float) -> int:
    frames_dir.mkdir(parents=True, exist_ok=True)
    run_cmd([
        "ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(video),
        "-vf", "fps=1/%g,scale=1280:-2" % FRAME_INTERVAL, "-q:v", "3",
        str(frames_dir / "frame_%04d.jpg"),
    ])
    return len([f for f in frames_dir.iterdir() if f.name.startswith("frame_") and f.name.endswith(".jpg")])


def extract_contact_sheet(video: Path, out: Path, duration: float) -> int:
    step = max(10, int((duration or 0) // 24) + (1 if (duration or 0) % 24 else 0))
    run_cmd([
        "ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(video),
        "-vf", "fps=1/%d,scale=320:-2,tile=6x4" % step, "-frames:v", "1", str(out),
    ])
    return step


# ───────────────────────── 本地转写 ─────────────────────────

def _fmt_ts(sec: float) -> str:
    ms = int(round(sec * 1000))
    h, ms = divmod(ms, 3600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return "%02d:%02d:%02d,%03d" % (h, m, s, ms)


def transcribe_audio(audio: Path, pkg: Path, model_name: str, lang: str) -> dict:
    from faster_whisper import WhisperModel
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, info = model.transcribe(
        str(audio),
        language=None if lang == "auto" else lang,
        vad_filter=False,
        beam_size=5,
        condition_on_previous_text=False,
        no_speech_threshold=None,
    )
    segs = []
    for s in segments:
        text = s.text.strip()
        if text:
            segs.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": text})
    data = {
        "model": model_name,
        "language": info.language,
        "language_probability": round(float(info.language_probability), 3),
        "duration": round(float(info.duration), 2),
        "segments": segs,
    }
    (pkg / "transcript.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    (pkg / "transcript.txt").write_text("".join(s["text"] for s in segs), encoding="utf-8")
    with open(pkg / "transcript.srt", "w", encoding="utf-8") as f:
        for i, s in enumerate(segs, 1):
            f.write("%d\n%s --> %s\n%s\n\n" % (i, _fmt_ts(s["start"]), _fmt_ts(s["end"]), s["text"]))
    return data


# ───────────────────────── 文档生成 ─────────────────────────

def _mmss(t: float) -> str:
    return "%02d:%02d" % (int(t) // 60, int(t) % 60)


def build_docs(pkg: Path, meta: dict, segs: list, frame_files: list, video_name: str,
               audio_name: str, bili_subtitle_note: str, notes: str):
    # frames_index.csv + timeline.md
    import csv
    rows = []
    md = [
        "# %s (%s)" % (meta["title"], meta["bvid"]),
        "",
        "- UP：%s" % meta["author"],
        "- 链接：https://www.bilibili.com/video/%s" % meta["bvid"],
        "- 时长：%s s，画面：%sx%s @ %s fps" % (meta["video"].get("duration_sec"), meta["video"].get("width"),
                                             meta["video"].get("height"), meta["video"].get("fps")),
        "- 帧间隔：%g s（共 %d 帧，1280x720）" % (FRAME_INTERVAL, len(frame_files)),
        "- 本地转写：faster-whisper %s（检测语言 %s，%d 段）" % (
            (meta.get("local_transcript") or {}).get("model", "small"),
            (meta.get("local_transcript") or {}).get("language", "?"),
            len(segs)),
        "",
        "## 时间线（帧 + 该帧前 2 秒内的本地转写）",
        "",
        "| 时间 | 帧文件 | 本地转写（该帧前 2 秒内） |",
        "|---|---|---|",
    ]
    for i, fn in enumerate(frame_files, 1):
        t = round((i - 1) * FRAME_INTERVAL, 2)
        lo, hi = max(0, t - FRAME_INTERVAL), t
        txt = " / ".join(s["text"] for s in segs if s["end"] > lo and s["start"] <= hi)
        rows.append([i, t, _mmss(t), fn, txt])
        md.append("| %s (%ds) | %s | %s |" % (_mmss(t), t, fn, txt.replace("|", "／")))
    with open(pkg / "frames_index.csv", "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["index", "time_sec", "time_mmss", "frame_file", "whisper_text_between_prev_and_this"])
        w.writerows(rows)
    (pkg / "timeline.md").write_text("\n".join(md) + "\n", encoding="utf-8")

    tr = meta.get("local_transcript") or {}
    readme = """# %s — %s

这个目录是「给另一个 AI 读懂视频」用的资料包（画面 + 音频 + 文本）。

## 文件清单

| 文件 | 说明 |
|---|---|
| `video/%s` | 原视频（本视频的完整视频文件，保持原始文件名） |
| `metadata.json` | 视频元信息：标题、UP、简介、链接、分辨率/帧率/时长、数据来源说明 |
| `audio/%s` | 从本地 mp4 直接抽取的原始音频（AAC，无重编码），可交给支持音频的 AI 听 |
| `transcript.txt` | 本地 faster-whisper 转写全文（语言：%s，%d 段） |
| `transcript.srt` | 带时间戳的转写字幕（双击/解析均可） |
| `transcript.json` | 带 start/end/text 的分段 JSON，便于程序读取 |
| `bili_subtitle.txt` | B站自带 AI 字幕（如有）：%s |
| `frames/frame_%%04d.jpg` | 每 %g 秒一帧，1280×720，共 %d 帧；第 n 帧对应 t=(n-1)×2 秒 |
| `frames_index.csv` | 帧文件 ↔ 时间戳 ↔ 该帧前 2 秒内本地转写文本 的对照表 |
| `timeline.md` | 同上内容的人类可读 Markdown 时间线 |
| `contact_sheet.jpg` | 每 %s 秒缩略图拼成的 6×4 总览（按行从左到右） |

## 建议的阅读顺序（给另一个 AI）

1. 读 `metadata.json` 了解视频背景与时长。
2. 看 `contact_sheet.jpg` 建立整体视觉印象。
3. 读 `bili_subtitle.txt`（如果有，歌词/字幕更准）和 `transcript.srt`（本地转写，有时间戳）。
4. 按 `timeline.md` 挑关键时刻，再看 `frames/` 中对应帧（可再抽更密的帧）。
5. 需要听音频时使用 `audio/%s`。

## 备注

- %s
- 本地转写是对歌曲人声的 ASR（faster-whisper %s），歌词（英文/日文）存在同音/漏词误差，日文歌尤其明显，仅供理解大意；有 `bili_subtitle.txt` 时以字幕为准。
- 本包由 awesome-bilibili-bot 的 pack.py 自动生成（yt-dlp + ffmpeg + faster-whisper）。
""" % (
        meta["bvid"], meta["title"], video_name, audio_name,
        tr.get("language", "?"), len(segs), bili_subtitle_note,
        FRAME_INTERVAL, len(frame_files), meta.get("contact_sheet", "10"),
        audio_name, notes, tr.get("model", "small"),
    )
    (pkg / "README.md").write_text(readme, encoding="utf-8")


# ───────────────────────── 主流程 ─────────────────────────

def build_pack(bvid: str, out_dir: Path, jobs_dir: Path, job_id: str,
               model_name: str, lang: str, overwrite: bool = False) -> dict:
    if not BVID_RE.match(bvid):
        raise RuntimeError("BV 号格式不对：%s" % bvid)
    if not CRED_FILE.exists():
        raise RuntimeError("还没有登录凭证：%s（先用 bili_login_start 扫码登录）" % CRED_FILE)
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        raise RuntimeError("找不到 ffmpeg/ffprobe：合并音视频和抽帧需要它们")
    try:
        import yt_dlp  # noqa: F401
    except Exception as e:  # noqa: BLE001
        raise RuntimeError("当前 Python 环境没有 yt-dlp：%s" % e)

    out_dir.mkdir(parents=True, exist_ok=True)
    url = "https://www.bilibili.com/video/%s" % bvid
    cookie_file = write_cookie_file()
    staging = out_dir / (".bili-pack-tmp-%s-%d-%d" % (bvid, os.getpid(), int(time.time())))
    warnings = []
    try:
        set_status(jobs_dir, job_id, "info", "读取视频信息")
        info = fetch_info_ytdlp(url, cookie_file)
        title = str(info.get("title") or bvid).strip()
        author = str(info.get("uploader") or info.get("channel") or "").strip()
        video_ext = str(info.get("ext") or "mp4").lower()
        if video_ext in ("mp4", "flv", "webm", "mkv"):
            pass
        else:
            video_ext = "mp4"
        video_name = "%s [%s].%s" % (title, bvid, video_ext)
        # yt-dlp 落盘时会清洗文件名；以它实际写出来的文件为准（下面下载后重新取）
        safe_title = sanitize_pack_title(title)
        pack_dir_name = "%s-%s-package" % (safe_title, bvid)
        final_dir = out_dir / pack_dir_name
        if final_dir.exists() and not overwrite:
            raise RuntimeError("目标目录已存在：%s（如需覆盖请传 overwrite=true）" % final_dir)

        staging.mkdir(parents=True, exist_ok=False)
        (staging / "video").mkdir()
        (staging / "audio").mkdir()
        (staging / "frames").mkdir()

        set_status(jobs_dir, job_id, "download", "下载视频（yt-dlp）")
        dl_info = download_video(url, cookie_file, staging / "video")
        title = str(dl_info.get("title") or title).strip()
        author = str(dl_info.get("uploader") or dl_info.get("channel") or author).strip()
        video_files = [p for p in (staging / "video").iterdir() if p.is_file() and p.suffix.lower() in (".mp4", ".mkv", ".webm", ".flv")]
        if not video_files:
            raise RuntimeError("yt-dlp 下载完成但没找到视频文件")
        video_path = max(video_files, key=lambda p: p.stat().st_size)
        video_name = video_path.name
        audio_name = video_path.stem + ".m4a"

        set_status(jobs_dir, job_id, "audio", "抽取音轨")
        audio_path = extract_audio(video_path, staging / "audio", video_path.stem)

        probe = probe_video(video_path)
        duration = float(probe.get("duration_sec") or dl_info.get("duration") or 0)

        set_status(jobs_dir, job_id, "frames", "抽取画面帧")
        n_frames = extract_frames(video_path, staging / "frames", duration)
        frame_files = sorted(f.name for f in (staging / "frames").iterdir()
                             if f.name.startswith("frame_") and f.name.endswith(".jpg"))
        sheet_step = 10
        try:
            sheet_step = extract_contact_sheet(video_path, staging / "contact_sheet.jpg", duration)
        except Exception as e:  # noqa: BLE001
            warnings.append("contact_sheet 生成失败：%s" % e)

        set_status(jobs_dir, job_id, "meta", "读取 B站元数据/字幕")
        bili_info, subtitle, bili_err = fetch_bilibili_meta(bvid)
        if bili_err:
            warnings.append("B站元数据读取失败（用 yt-dlp 信息兜底）：%s" % bili_err)
        if bili_info:
            title = str(bili_info.get("title") or title)
            author = str((bili_info.get("owner") or {}).get("name") or author)
            desc = str(bili_info.get("desc") or dl_info.get("description") or "")
            stat_raw = bili_info.get("stat") or {}
            stat = {
                "view": stat_raw.get("view", 0), "danmaku": stat_raw.get("danmaku", 0),
                "reply": stat_raw.get("reply", 0), "favorite": stat_raw.get("favorite", 0),
                "coin": stat_raw.get("coin", 0), "like": stat_raw.get("like", 0),
                "share": stat_raw.get("share", 0),
            }
            aid = bili_info.get("aid")
        else:
            desc = str(dl_info.get("description") or "")
            stat = {
                "view": dl_info.get("view_count") or 0,
                "danmaku": dl_info.get("comment_count") or 0,
                "reply": dl_info.get("comment_count") or 0,
                "favorite": dl_info.get("favorite_count") or 0,
                "coin": 0,
                "like": dl_info.get("like_count") or 0,
                "share": dl_info.get("repost_count") or 0,
            }
            aid = None
        if subtitle and subtitle.get("text"):
            (staging / "bili_subtitle.txt").write_text(
                "来源：B站 AI 字幕（bili_subtitle，language=%s，segments=%d）\n\n%s\n" % (
                    subtitle.get("language", ""), subtitle.get("segments", 0), subtitle["text"]),
                encoding="utf-8")
            bili_subtitle_note = "有（B站 AI 字幕，%s，%d 段）→ bili_subtitle.txt" % (
                subtitle.get("language", ""), subtitle.get("segments", 0))
            has_subtitle = True
        else:
            bili_subtitle_note = "无（该视频没有字幕）"
            has_subtitle = False

        set_status(jobs_dir, job_id, "transcribe", "本地音频转写（faster-whisper %s）" % model_name)
        transcript = None
        tr_error = ""
        segs = []
        try:
            transcript = transcribe_audio(audio_path, staging, model_name, lang)
            segs = transcript["segments"]
        except Exception as e:  # noqa: BLE001
            tr_error = str(e)
            warnings.append("本地转写失败：%s" % tr_error)

        meta = {
            "bvid": bvid,
            "aid": aid,
            "url": url,
            "title": title,
            "author": author,
            "description": desc,
            "stat": stat,
            "pack_dir": pack_dir_name,
            "video_file": "video/" + video_name,
            "original_download_filename": video_name,
            "audio_file": "audio/%s (AAC, copied from source mp4 without re-encoding)" % audio_name,
            "video": probe,
            "bili_subtitle": bili_subtitle_note,
            "local_transcript": ({
                "engine": "faster-whisper",
                "model": transcript["model"],
                "language": transcript["language"],
                "language_probability": transcript["language_probability"],
                "segments": len(transcript["segments"]),
                "files": ["transcript.txt", "transcript.srt", "transcript.json"],
            } if transcript else {"error": tr_error}),
            "frame_extraction": {
                "interval_sec": FRAME_INTERVAL,
                "resolution": "1280x720",
                "count": n_frames,
                "dir": "frames/",
                "time_formula": "time_sec = (index - 1) * 2  (frame_%04d.jpg, index starts at 1)",
                "first_frame_time_sec": 0,
                "last_frame_time_sec": round((n_frames - 1) * FRAME_INTERVAL, 2),
            },
            "contact_sheet": "contact_sheet.jpg (24 tiles, %ds apart, 6 columns x 4 rows, row-major)" % sheet_step,
            "notes": "来源：B站 https://www.bilibili.com/video/%s（yt-dlp 下载；自动生成 video-pack）。" % bvid,
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "generator": "awesome-bilibili-bot pack.py",
        }
        write_json_atomic(staging / "metadata.json", meta)
        build_docs(staging, meta, segs, frame_files, video_name, audio_name,
                   bili_subtitle_note, meta["notes"])

        set_status(jobs_dir, job_id, "finalize", "整理目录")
        if final_dir.exists():
            if overwrite:
                shutil.rmtree(final_dir)
            else:
                raise RuntimeError("目标目录已存在：%s" % final_dir)
        os.replace(str(staging), str(final_dir))
        return {
            "ok": True,
            "state": "done",
            "bvid": bvid,
            "title": title,
            "author": author,
            "package_dir": str(final_dir),
            "pack_dir": pack_dir_name,
            "video_file": "video/" + video_name,
            "audio_file": "audio/" + audio_name,
            "frame_count": n_frames,
            "duration_sec": probe.get("duration_sec"),
            "has_bili_subtitle": has_subtitle,
            "transcript": ({
                "language": transcript["language"],
                "segments": len(segs),
            } if transcript else None),
            "warnings": warnings,
        }
    finally:
        try:
            os.unlink(cookie_file)
        except Exception:
            pass
        # 失败时清掉半成品 staging
        try:
            if staging.exists():
                shutil.rmtree(staging, ignore_errors=True)
        except Exception:
            pass


def main() -> int:
    ap = argparse.ArgumentParser(description="下载 B站视频并打包成标准 video-pack")
    ap.add_argument("--bvid", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--job-id", required=True)
    ap.add_argument("--jobs-dir", required=True)
    ap.add_argument("--model", default=os.environ.get("BILI_DUTY_ASR_MODEL", "small"))
    ap.add_argument("--lang", default="auto")
    ap.add_argument("--overwrite", action="store_true")
    args = ap.parse_args()

    bvid = str(args.bvid).strip()
    out_dir = Path(args.out_dir).expanduser().resolve()
    jobs_dir = Path(args.jobs_dir).expanduser().resolve()
    jobs_dir.mkdir(parents=True, exist_ok=True)
    result_path = jobs_dir / (args.job_id + ".result.json")

    try:
        result = build_pack(bvid, out_dir, jobs_dir, args.job_id, args.model, args.lang, args.overwrite)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        result = {
            "ok": False,
            "state": "error",
            "bvid": bvid,
            "error": str(e) or type(e).__name__,
        }
    try:
        result["finished_at"] = int(time.time())
        result["job_id"] = args.job_id
        write_json_atomic(result_path, result)
    except Exception:
        traceback.print_exc()
        return 1
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
