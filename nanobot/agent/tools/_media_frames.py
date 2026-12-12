"""Bounded visual samples from an already-authorized MP4. No PATH search or ffprobe."""

from __future__ import annotations

import asyncio
import io
import os
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

WINDOW_SECONDS = 12
_FRAME_COUNT = 6
_SIDE = 512
_WALL_SECONDS = 12


def _executable() -> Path:
    path = Path(os.environ.get("NANOBOT_FFMPEG", ""))
    if (not path.is_absolute() or path.as_posix().startswith("//")
            or (os.name == "nt" and path.suffix.lower() != ".exe") or not path.is_file()):
        raise ValueError("Set NANOBOT_FFMPEG to the absolute path of a trusted local FFmpeg binary for MP4 sampling.")
    return path


def _arguments(start_ms: int) -> list[str]:
    # Input -ss seeks and rebases PTS relative to the request. Preserve the first
    # frame's offset: on VFR input it need not land exactly at the requested time.
    vf = (f"trim=start=0:end={WINDOW_SECONDS},"
          r"select=isnan(prev_selected_t)+gte(t-prev_selected_t\,2),"
          f"scale={_SIDE}:{_SIDE}:force_original_aspect_ratio=decrease,settb=1/1000")
    return ["-nostdin", "-v", "error", "-n", "-cpucount", "1", "-timelimit", "8",
            "-max_alloc", str(64 << 20), "-threads", "1", "-filter_threads", "1",
            # fd: is the seekable stdin file. No file/network input protocol, nested
            # demuxers, external tracks, playlists, or user-controlled input paths.
            "-protocol_whitelist", "fd", "-format_whitelist", "mov", "-f", "mov",
            "-enable_drefs", "0", "-use_absolute_path", "0", "-max_streams", "16",
            "-max_pixels", str(4096 * 2160), "-codec_whitelist", "h264,hevc,mpeg4",
            "-ss", f"{start_ms / 1000:.3f}", "-t", str(WINDOW_SECONDS), "-i", "fd:",
            "-map", "0:V:0", "-an", "-dn", "-sn", "-map_metadata", "-1",
            "-vf", vf, "-frames:v", str(_FRAME_COUNT), "-threads", "1", "-fps_mode", "passthrough",
            "-enc_time_base", "1:1000", "-frame_pts", "1", "-c:v", "ppm", "-pix_fmt", "rgb24",
            "-f", "image2", "%05d.ppm"]


async def sample_mp4(raw: bytes, start_ms: int) -> list[tuple[int, bytes]]:
    """Return (milliseconds from recording start, JPEG). Fail closed before upload."""
    exe = _executable()
    if not 0 < len(raw) <= 32 << 20:
        raise ValueError("MP4 exceeds the sampler's input size limit.")
    with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryFile(dir=directory) as src:
        src.write(raw)
        src.seek(0)
        # Only trusted argv. In particular don't inherit FFREPORT, proxies or credentials.
        env = {k: os.environ[k] for k in ("SystemRoot",) if k in os.environ}
        with subprocess.Popen([exe, *_arguments(start_ms)], cwd=directory, env=env, stdin=src,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
            try:
                code = await asyncio.wait_for(asyncio.to_thread(proc.wait), _WALL_SECONDS)
            except TimeoutError:
                raise ValueError("MP4 sampling timed out; no frames were sent.") from None
            finally:
                if proc.poll() is None:
                    proc.kill()
                # Popen.__exit__ reaps the child before either temporary is removed.
        files = sorted(Path(directory).glob("*.ppm"))
        if not code and not files:
            raise ValueError("No video frames in the selected interval; try an earlier start_seconds.")
        if code or len(files) > _FRAME_COUNT:
            raise ValueError("Could not sample this MP4; use a self-contained H.264, HEVC or MPEG-4 video and FFmpeg with fd: support.")
        frames: list[tuple[int, bytes]] = []
        for file in files:
            ms = int(file.stem)
            if not 0 <= ms <= WINDOW_SECONDS * 1000 or file.stat().st_size > _SIDE**2 * 3 + 64:
                raise ValueError("Invalid sampled frame.")
            with Image.open(file, formats=["PPM"]) as image:
                if max(image.size) > _SIDE:
                    raise ValueError("Sampled frame exceeds the pixel limit.")
                out = io.BytesIO()
                image.save(out, format="JPEG", quality=80)
            if out.tell() > 256 << 10:
                raise ValueError("Sampled frame exceeds the byte limit.")
            frames.append((start_ms + ms, out.getvalue()))
        return frames
