"""Propose the storefront categories for each track of an official BGM batch.

The import page (/admin/marketplace) needs a genre, a scenario and a mood for
every track, from the catalogue's fixed lists (packages/contracts/src/bgm.ts).
batch-01's manifest left them empty, and one value for all thirty is wrong:
"which style are these thirty, how would I know" (product owner, 2026-11-30).

Per track this reads, strongest first:
  1. what generated it: any text under generation/ that names the track's id
     or file (prompts, tags, settings), and the manifest's own style/mood/
     scenario/prompt columns when they are filled;
  2. the title (海岸晨风, 深夜书店 carry a place, a time, a feeling);
  3. the audio: tempo, loudness and brightness, for what the words leave open.

It writes the three columns the import page reads (genre, catalog_scenario,
catalog_mood) into a copy of manifest.csv, with the evidence for each choice,
and prints a table to read before importing. Nothing is uploaded; the masters
are read, never changed.

    python tag_official_batch.py /bgm/batch-01            # writes manifest.tagged.csv, prints the table
    python tag_official_batch.py /bgm/batch-01 --apply    # also keeps manifest.orig.csv and replaces manifest.csv

--apply needs the batch mounted read-write.
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np

GENRES = ["japanese_healing", "lofi", "jazz", "pop", "ambient", "electronic", "cinematic"]
SCENARIOS = ["travel", "food", "pet", "vlog", "ad", "tech", "holiday"]
MOODS = ["warm", "romantic", "cheerful", "calm", "energetic", "mysterious"]

# Words in a prompt, a style or a title that point at one value. Chinese,
# Japanese and English, as the batches are written in all three.
GENRE_WORDS = {
    "japanese_healing": ["治愈", "治癒", "日系", "癒し", "ヒーリング", "healing", "ghibli", "ジブリ", "acoustic guitar", "木吉他", "八音盒", "music box", "木琴"],
    "lofi": ["lofi", "lo-fi", "lo fi", "低保真", "chillhop", "chill hop", "boom bap", "vinyl", "黑胶", "唱片噪"],
    "jazz": ["jazz", "爵士", "ジャズ", "swing", "bossa", "波萨", "saxophone", "萨克斯", "upright bass", "walking bass", "piano trio"],
    "pop": ["pop", "流行", "ポップ", "j-pop", "city pop", "シティポップ", "funk", "放克"],
    "ambient": ["ambient", "氛围", "環境音", "アンビエント", "drone", "pad", "atmospheric", "空灵", "冥想", "meditation", "白噪"],
    "electronic": ["electronic", "电子", "エレクトロ", "synth", "合成器", "edm", "house", "techno", "trance", "future bass", "chiptune", "8-bit", "synthwave", "赛博"],
    "cinematic": ["cinematic", "电影", "映画", "orchestra", "orchestral", "管弦", "交响", "史诗", "epic", "trailer", "string section", "弦乐"],
}
SCENARIO_WORDS = {
    "travel": ["旅", "旅行", "旅途", "公路", "海岸", "海边", "海", "山", "湖", "森林", "风景", "列车", "火车", "航", "旅人", "travel", "trip", "road", "coast", "ocean", "mountain", "journey", "散歩", "街歩き"],
    "food": ["咖啡", "厨房", "餐", "甜点", "早餐", "早饭", "茶", "料理", "面包", "烘焙", "cafe", "café", "coffee", "kitchen", "food", "cook", "bakery", "tea", "breakfast", "カフェ", "キッチン"],
    "pet": ["猫", "狗", "宠物", "喵", "汪", "毛孩", "犬", "ねこ", "いぬ", "pet", "cat", "dog", "kitten", "puppy"],
    "vlog": ["日常", "生活", "书店", "通勤", "房间", "周末", "午后", "城市", "街角", "vlog", "daily", "room", "weekend", "study", "自习", "暮らし", "部屋"],
    "ad": ["品牌", "产品", "广告", "发布", "开箱", "促销", "brand", "product", "commercial", "advert", "launch", "showcase", "広告"],
    "tech": ["科技", "数码", "未来", "赛博", "代码", "电路", "智能", "宇宙", "tech", "digital", "future", "cyber", "code", "ai ", "テック"],
    "holiday": ["圣诞", "新年", "春节", "节日", "生日", "假期", "派对", "烟花", "christmas", "new year", "holiday", "birthday", "party", "festival", "クリスマス", "お正月"],
}
MOOD_WORDS = {
    "warm": ["温暖", "温柔", "暖", "阳光", "午后", "晨", "早晨", "家", "灯火", "暖かい", "warm", "cozy", "gentle", "tender", "sunny"],
    "romantic": ["浪漫", "恋", "爱", "情人", "约会", "玫瑰", "心动", "ロマン", "恋愛", "romantic", "love", "date", "kiss"],
    "cheerful": ["欢快", "快乐", "轻快", "活泼", "雀跃", "明亮", "夏日", "跳跃", "楽しい", "明るい", "cheerful", "happy", "playful", "bright", "upbeat", "bouncy"],
    "calm": ["平静", "宁静", "安静", "静谧", "舒缓", "慢", "放松", "微风", "晨风", "细雨", "雨", "书店", "静か", "穏やか", "calm", "peaceful", "relax", "quiet", "soft", "gentle breeze"],
    "energetic": ["活力", "燃", "激昂", "热血", "奔跑", "冲刺", "动感", "速度", "力量", "元気", "energetic", "powerful", "driving", "intense", "run", "dance"],
    "mysterious": ["神秘", "迷雾", "深夜", "星空", "月光", "午夜", "幽", "暗", "谜", "夜", "ミステリ", "mysterious", "mystery", "midnight", "dark", "night", "moon"],
}


@dataclass
class Features:
    bpm: float | None
    loudness_db: float
    brightness_hz: float


def decode(path: Path, rate: int = 22050, seconds: int = 90) -> np.ndarray:
    """Mono float samples of the first `seconds` (enough to judge, quick to read)."""
    pcm = subprocess.run(
        ["ffmpeg", "-v", "error", "-t", str(seconds), "-i", str(path), "-ac", "1", "-ar", str(rate), "-f", "f32le", "-"],
        check=True, capture_output=True).stdout
    return np.frombuffer(pcm, dtype=np.float32)


def features(samples: np.ndarray, rate: int = 22050) -> Features:
    """Tempo from the onset envelope's autocorrelation, loudness as RMS dBFS, brightness as spectral centroid."""
    if samples.size < rate * 5:
        return Features(None, -60.0, 0.0)
    hop = 512
    frames = samples[: samples.size // hop * hop].reshape(-1, hop)
    energy = np.sqrt((frames ** 2).mean(axis=1) + 1e-12)
    onset = np.maximum(0.0, np.diff(np.log(energy + 1e-6)))
    onset -= onset.mean()
    ac = np.correlate(onset, onset, mode="full")[onset.size - 1:]
    fps = rate / hop
    lags = np.arange(ac.size)
    lo, hi = int(fps * 60 / 180), int(fps * 60 / 60)  # 60–180 BPM
    window = ac[lo:hi]
    bpm = float(60 * fps / lags[lo + int(np.argmax(window))]) if window.size and window.max() > 0 else None
    loud = float(20 * np.log10(np.sqrt((samples ** 2).mean()) + 1e-9))
    spec = np.abs(np.fft.rfft(samples[: rate * 30] * np.hanning(min(samples.size, rate * 30))))
    freqs = np.fft.rfftfreq(min(samples.size, rate * 30), 1 / rate)
    bright = float((spec * freqs).sum() / (spec.sum() + 1e-9))
    return Features(bpm, loud, bright)


# Generic words count for less than specific ones: a cat in the afternoon is a
# pet video before it is a daily vlog.
WEAK = {"vlog": 0.5}
# Where the words come from: what generated the track says the most, the title the least.
SOURCE_WEIGHT = {"generation": 3.0, "manifest": 2.0, "title": 1.0}


def score(text: str, table: dict[str, list[str]]) -> dict[str, float]:
    t = text.lower()
    return {key: WEAK.get(key, 1.0) * sum(t.count(w.lower()) for w in words) for key, words in table.items()}


def first_mention(text: str, table: dict[str, list[str]], key: str) -> tuple[int, int]:
    """Tie order: the more specific (longer) word first — 晨风 over 晨 — then the earlier one."""
    t = text.lower()
    hits = [(-len(w), t.find(w.lower())) for w in table[key] if w.lower() in t]
    return min(hits) if hits else (0, 10**9)


def genre_from_audio(f: Features) -> str:
    if f.bpm is None or f.loudness_db < -30:
        return "ambient"
    if f.bpm < 80 and f.brightness_hz < 1800:
        return "ambient" if f.loudness_db < -22 else "japanese_healing"
    if f.bpm < 100:
        return "lofi"
    if f.bpm >= 120 and f.loudness_db > -16:
        return "electronic"
    return "pop"


def mood_from_audio(f: Features) -> str:
    if f.bpm is None or f.loudness_db < -26:
        return "calm"
    if f.bpm >= 120 and f.loudness_db > -16:
        return "energetic"
    if f.bpm >= 105 and f.brightness_hz > 2200:
        return "cheerful"
    if f.brightness_hz < 1500:
        return "mysterious" if f.loudness_db < -20 else "warm"
    return "warm" if f.bpm < 100 else "cheerful"


def generation_text(batch: Path, track_id: str, file: str) -> str:
    """Every text under generation/ that names this track (by id or file stem), concatenated."""
    root = batch / "generation"
    if not root.is_dir():
        return ""
    stem = Path(file).stem.lower()
    keys = [k for k in {track_id.lower(), stem} if k]
    out: list[str] = []
    for p in sorted(root.rglob("*")):
        if not p.is_file() or p.stat().st_size > 2_000_000 or p.suffix.lower() not in {".json", ".txt", ".md", ".csv", ".yaml", ".yml", ".log"}:
            continue
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        named_by_path = any(k in p.name.lower() for k in keys)
        if named_by_path:
            out.append(text)
            continue
        # A shared file (one json for the batch): keep only the parts that name this track.
        if p.suffix.lower() == ".json":
            try:
                data = json.loads(text)
            except ValueError:
                data = None
            for item in walk(data):
                blob = json.dumps(item, ensure_ascii=False).lower()
                if any(k in blob for k in keys):
                    out.append(blob)
        else:
            out += [line for line in text.splitlines() if any(k in line.lower() for k in keys)]
    return "\n".join(out)[:20000]


def walk(node):
    """Leaf-most dicts of a JSON document: one per generated item, wherever it sits."""
    if isinstance(node, dict):
        children = [v for v in node.values() if isinstance(v, (dict, list))]
        if not children or any(isinstance(v, str) for v in node.values()):
            yield node
        for v in children:
            yield from walk(v)
    elif isinstance(node, list):
        for v in node:
            yield from walk(v)


def decide(title: str, generated: str, sheet: str, f: Features | None) -> dict[str, tuple[str, str]]:
    """Each category's value and where it came from: generation, manifest, title or audio."""
    out: dict[str, tuple[str, str]] = {}
    sources = (("generation", generated), ("manifest", sheet), ("title", title))
    for name, table, fallback in (("genre", GENRE_WORDS, genre_from_audio), ("scenario", SCENARIO_WORDS, None), ("mood", MOOD_WORDS, mood_from_audio)):
        # Every source's words, weighted by how much that source knows.
        per_source = {src: score(text, table) for src, text in sources}
        total = {k: sum(SOURCE_WEIGHT[src] * per_source[src][k] for src, _ in sources) for k in table}
        top = max(total.values(), default=0)
        heard = fallback(f) if fallback and f is not None else None
        if top <= 0:
            out[name] = (heard, "audio") if heard else ("vlog" if name == "scenario" else ("lofi" if name == "genre" else "calm"), "default")
            continue
        tied = [k for k, v in total.items() if v == top]
        if len(tied) > 1:
            # The audio settles a tie when it agrees with one side; else the word said first in the strongest source.
            if heard in tied:
                tied = [heard]
            else:
                text = next(t for src, t in sources if any(per_source[src][k] for k in tied))
                tied.sort(key=lambda k: first_mention(text, table, k))
        winner = tied[0]
        source = max(sources, key=lambda s: SOURCE_WEIGHT[s[0]] * per_source[s[0]][winner])[0]
        out[name] = (winner, source)
    return out


def read_rows(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    with path.open(newline="", encoding="utf-8-sig") as fh:
        reader = csv.DictReader(fh)
        return [h.strip() for h in reader.fieldnames or []], [{(k or "").strip(): (v or "") for k, v in r.items()} for r in reader]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("batch", type=Path)
    ap.add_argument("--apply", action="store_true", help="keep manifest.orig.csv and write the tags into manifest.csv")
    ap.add_argument("--out", type=Path, help="where to write the tagged copy (default: <batch>/manifest.tagged.csv)")
    args = ap.parse_args()
    batch: Path = args.batch
    head, rows = read_rows(batch / "manifest.csv")
    for col in ("genre", "catalog_scenario", "catalog_mood"):
        if col not in head:
            head.append(col)

    table = []
    for r in rows:
        file = re.sub(r"^\.?/?masters/", "", r.get("file", "").strip(), flags=re.IGNORECASE)
        master = batch / "masters" / file
        f = None
        if master.is_file():
            try:
                f = features(decode(master))
            except (subprocess.CalledProcessError, OSError, ValueError) as e:
                print(f"! {r.get('id')}: could not read the audio ({e}); words only", file=sys.stderr)
        sheet = " ".join(r.get(c, "") for c in ("style", "mood", "scenario", "prompt", "note"))
        d = decide(r.get("title", ""), generation_text(batch, r.get("id", ""), file), sheet, f)
        # A value already written in the sheet is the owner's; never overwrite it.
        r["genre"] = r.get("genre") or d["genre"][0]
        r["catalog_scenario"] = r.get("catalog_scenario") or d["scenario"][0]
        r["catalog_mood"] = r.get("catalog_mood") or d["mood"][0]
        table.append((r.get("id", ""), r.get("title", ""), r["genre"], d["genre"][1], r["catalog_scenario"], d["scenario"][1],
                      r["catalog_mood"], d["mood"][1], f))

    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=head, extrasaction="ignore", lineterminator="\n")
    w.writeheader()
    for r in rows:
        w.writerow({h: r.get(h, "") for h in head})
    out = args.out or batch / "manifest.tagged.csv"
    if args.apply:
        orig = batch / "manifest.orig.csv"
        if not orig.exists():
            orig.write_bytes((batch / "manifest.csv").read_bytes())
        out = batch / "manifest.csv"
    out.write_text(buf.getvalue(), encoding="utf-8")

    print(f"{'id':<6} {'title':<14} {'genre':<17} {'scenario':<9} {'mood':<11} audio")
    for (i, title, g, gs, s, ss, m, ms, f) in table:
        audio = f"{f.bpm:.0f} BPM, {f.loudness_db:.0f} dB, {f.brightness_hz:.0f} Hz" if f and f.bpm else "-"
        print(f"{i:<6} {title:<14} {g:<12}({gs[:5]}) {s:<9}({ss[:5]}) {m:<10}({ms[:5]}) {audio}")
    counts = {name: {} for name in ("genre", "scenario", "mood")}
    for t in table:
        for name, v in (("genre", t[2]), ("scenario", t[4]), ("mood", t[6])):
            counts[name][v] = counts[name].get(v, 0) + 1
    print("\n" + "; ".join(f"{k}: " + ", ".join(f"{v} {n}" for v, n in sorted(c.items(), key=lambda x: -x[1])) for k, c in counts.items()))
    print(f"\nwrote {out}")


if __name__ == "__main__":
    main()
