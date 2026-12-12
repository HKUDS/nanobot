import asyncio
import io
import os
import subprocess
import sys
from pathlib import Path

import pytest
from PIL import Image

from nanobot.agent.tools import _media_frames as sampler


@pytest.mark.skipif(not os.environ.get("NANOBOT_FFMPEG"), reason="optional local FFmpeg not configured")
async def test_real_bounded_visual_samples(tmp_path):
    clip = tmp_path / "clip.mp4"
    subprocess.run([os.environ["NANOBOT_FFMPEG"], "-nostdin", "-v", "error", "-f", "lavfi", "-i",
                    "color=blue:s=64x32:r=4:d=3[b];color=yellow:s=64x32:r=4:d=13[y];[b][y]concat",
                    "-f", "lavfi", "-i", "sine=d=16", "-c:a", "aac", "-c:v", "libx264", "-threads", "1", str(clip)], check=True, timeout=12)
    raw = clip.read_bytes()  # moov at EOF: extraction requires a seekable source
    frames = await sampler.sample_mp4(raw, 0)
    assert [ms for ms, _ in frames] == [0, 2000, 4000, 6000, 8000, 10000]
    for ms, data in frames:
        with Image.open(io.BytesIO(data)) as image:
            assert image.format == "JPEG" and max(image.size) <= 512
            red, green, blue = image.convert("RGB").getpixel((0, 0))
            assert blue > max(red, green) if ms < 3000 else blue < min(red, green)
    frames = await sampler.sample_mp4(raw, 12125)  # halfway between 4 fps samples
    assert [ms for ms, _ in frames] == [12250, 14250]
    with pytest.raises(ValueError, match="No video frames"):
        await sampler.sample_mp4(raw, 18000)
    with pytest.raises(ValueError, match="Could not sample"):
        await sampler.sample_mp4(b"\0\0\0\x18ftypisom-no-video", 0)


def test_ffmpeg_confines_inputs_and_limits_work():
    args = sampler._arguments(0)
    for option, value in {"-protocol_whitelist": "fd", "-format_whitelist": "mov", "-i": "fd:",
                          "-enable_drefs": "0", "-use_absolute_path": "0", "-f": "mov",
                          "-timelimit": "8", "-cpucount": "1", "-threads": "1", "-t": "12",
                          "-frames:v": "6", "-map": "0:V:0"}.items():
        assert args[args.index(option) + 1] == value


@pytest.mark.parametrize("cancel", [True, False], ids=["cancel", "timeout"])
async def test_sampler_reaps_real_child(monkeypatch, tmp_path, cancel):
    # Use the actual interpreter rather than a Windows venv launcher process.
    exe = Path(sys.base_prefix, "python.exe") if os.name == "nt" else Path(sys.executable)
    monkeypatch.setenv("NANOBOT_FFMPEG", str(exe))
    marker = tmp_path / "started"
    script = ("import os,time,pathlib; "
              f"pathlib.Path({str(marker)!r}).write_text(os.getcwd()); time.sleep(60)")
    monkeypatch.setattr(sampler, "_arguments", lambda _: ["-c", script])
    monkeypatch.setattr(sampler, "_WALL_SECONDS", 5 if cancel else 1)
    children = []
    popen = subprocess.Popen

    def spawn(*args, **kwargs):
        proc = popen(*args, **kwargs)
        children.append(proc)
        return proc

    monkeypatch.setattr(subprocess, "Popen", spawn)
    task = asyncio.create_task(sampler.sample_mp4(b"local bytes", 0))
    if cancel:
        async with asyncio.timeout(4):
            while not marker.exists():
                await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(ValueError, match="timed out"):
            await task
    assert len(children) == 1 and children[0].poll() is not None
    assert not Path(marker.read_text()).exists()  # private temporary directory removed
