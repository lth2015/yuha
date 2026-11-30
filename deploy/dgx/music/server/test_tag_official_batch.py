"""tag_official_batch: storefront categories proposed per track, from what generated it, its title and its audio."""
import csv
import json
import sys
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

import tag_official_batch as tag

HEAD = "id,file,title,series,style,mood,scenario,cover,model,model_version,seed,prompt,generated_at,note"


class TestDecide(unittest.TestCase):
    def test_titles_like_batch_01_carry_a_place_and_a_feeling(self):
        d = tag.decide("海岸晨风", "", "", None)
        self.assertEqual((d["scenario"][0], d["mood"][0]), ("travel", "calm"))
        self.assertEqual(tag.decide("深夜书店", "", "", None)["scenario"][0], "vlog")
        self.assertEqual(tag.decide("深夜书店", "", "", None)["mood"][0], "mysterious")
        self.assertEqual(tag.decide("猫咪的午后", "", "", None)["scenario"][0], "pet")
        self.assertEqual(tag.decide("圣诞前夜", "", "", None)["scenario"][0], "holiday")

    def test_what_generated_it_outranks_the_title(self):
        d = tag.decide("深夜书店", "driving synthwave, intense, neon city", "", None)
        self.assertEqual(d["genre"], ("electronic", "generation"))
        self.assertEqual(d["mood"], ("energetic", "generation"))

    def test_the_audio_decides_only_what_the_words_leave_open(self):
        slow_quiet = tag.Features(bpm=68, loudness_db=-28, brightness_hz=1200)
        fast_loud = tag.Features(bpm=128, loudness_db=-10, brightness_hz=2600)
        self.assertEqual(tag.decide("无题", "", "", slow_quiet)["genre"], ("ambient", "audio"))
        self.assertEqual(tag.decide("无题", "", "", fast_loud)["genre"], ("electronic", "audio"))
        self.assertEqual(tag.decide("无题", "", "", fast_loud)["mood"], ("energetic", "audio"))
        # No words and no audio: a stated default, said to be one.
        self.assertEqual(tag.decide("无题", "", "", None)["scenario"], ("vlog", "default"))

    def test_every_value_is_one_the_catalogue_accepts(self):
        for title in ["海岸晨风", "深夜书店", "无题", "Coffee at dawn", "Cyber run"]:
            d = tag.decide(title, "", "", tag.Features(100, -18, 2000))
            self.assertIn(d["genre"][0], tag.GENRES)
            self.assertIn(d["scenario"][0], tag.SCENARIOS)
            self.assertIn(d["mood"][0], tag.MOODS)


class TestAudio(unittest.TestCase):
    def test_tempo_of_a_click_track(self):
        rate = 22050
        x = np.zeros(rate * 30, dtype=np.float32)
        for i in range(0, x.size, int(rate * 60 / 120)):
            x[i:i + 200] = 0.8
        self.assertAlmostEqual(tag.features(x, rate).bpm, 120, delta=4)


class TestBatch(unittest.TestCase):
    def test_writes_the_three_columns_the_import_page_reads_and_keeps_the_owners(self):
        with tempfile.TemporaryDirectory() as d:
            b = Path(d)
            (b / "masters").mkdir()
            (b / "generation").mkdir()
            # Written without ffmpeg: CI's Python step runs before ffmpeg is installed.
            # Where ffmpeg is missing the audio is skipped and the words decide, as asserted below.
            tone = (np.sin(np.arange(22050 * 8) * 2 * np.pi * 440 / 22050) * 12000).astype("<i2").tobytes()
            for name in ("01-海岸晨风.wav", "02-深夜书店.wav"):
                with wave.open(str(b / "masters" / name), "wb") as w:
                    w.setnchannels(1); w.setsampwidth(2); w.setframerate(22050); w.writeframes(tone)
            (b / "manifest.csv").write_text("\n".join([
                HEAD + ",catalog_mood",
                "OB01,masters/01-海岸晨风.wav,海岸晨风,batch-01,,,,,,,,,,,",
                "OB02,masters/02-深夜书店.wav,深夜书店,batch-01,,,,,,,,,,,romantic",
            ]) + "\n", encoding="utf-8")
            (b / "generation" / "batch.json").write_text(json.dumps({"tracks": [{"id": "OB01", "prompt": "lo-fi beat, vinyl crackle"}]}), encoding="utf-8")
            sys.argv = ["tag", str(b)]
            tag.main()
            with (b / "manifest.tagged.csv").open(encoding="utf-8") as fh:
                rows = {r["id"]: r for r in csv.DictReader(fh)}
            self.assertEqual(rows["OB01"]["genre"], "lofi")  # from the generation record
            self.assertEqual(rows["OB01"]["catalog_scenario"], "travel")  # from the title
            self.assertEqual(rows["OB02"]["catalog_mood"], "romantic")  # the owner's, untouched
            for r in rows.values():
                self.assertIn(r["genre"], tag.GENRES)
                self.assertIn(r["catalog_scenario"], tag.SCENARIOS)
            # The original sheet is not changed without --apply.
            self.assertNotIn("genre", (b / "manifest.csv").read_text(encoding="utf-8").splitlines()[0])


if __name__ == "__main__":
    unittest.main()
