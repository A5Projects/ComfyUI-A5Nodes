import importlib.util
import math
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import torch


def load_node():
    comfy = types.ModuleType("comfy")
    management = types.ModuleType("comfy.model_management")
    management.intermediate_device = lambda: torch.device("cpu")
    management.intermediate_dtype = lambda: torch.float32
    comfy.model_management = management
    path = Path(__file__).resolve().parents[1] / "A5Universal_latent_presets/A5Universal_latent_presets.py"
    spec = importlib.util.spec_from_file_location("a5_latent_under_test", path)
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {"comfy": comfy, "comfy.model_management": management}):
        spec.loader.exec_module(module)
    return module


latent = load_node()


class LatentPresetTests(unittest.TestCase):
    def generate(self, **kwargs):
        return latent.A5Universal_latent_presets().generate(
            **{"latent_type": latent.LATENT_TYPE_FLUX2, **kwargs})

    def test_schema_has_continuous_megapixels_and_six_aspects(self):
        schema = latent.A5Universal_latent_presets.INPUT_TYPES()
        self.assertNotIn("preset", schema["required"])
        self.assertEqual(schema["optional"]["megapixels"][0], "FLOAT")
        self.assertGreaterEqual(schema["optional"]["megapixels"][1]["max"], 16)
        self.assertEqual(len(schema["optional"]["aspect_ratio"][0]), 6)
        self.assertTrue(schema["optional"]["preset"][1]["forceInput"])
        # Old API prompts need no newly required input.
        self.assertEqual(set(schema["required"]), {"latent_type", "width", "height", "invert", "batch_size"})

    def test_square_targets_and_custom_values(self):
        for mp, dimension in [(1, 1024), (4, 2048), (8, 2912), (16, 4096), (2.25, 1536)]:
            with self.subTest(megapixels=mp):
                self.assertEqual(latent.megapixel_dimensions(mp, "1:1 (Square)"), (dimension, dimension))

    def test_all_aspects_at_8_and_16_megapixels(self):
        for mp in (8, 16):
            for aspect, (rw, rh) in latent.ASPECT_RATIOS.items():
                with self.subTest(megapixels=mp, aspect=aspect):
                    width, height = latent.megapixel_dimensions(mp, aspect)
                    self.assertEqual(width % 32, 0)
                    self.assertEqual(height % 32, 0)
                    self.assertLess(abs(width / height - rw / rh), 0.03)
                    self.assertLess(abs(width * height / (mp * 1024**2) - 1), 0.02)

    def test_invalid_targets_fail_before_allocation(self):
        for mp in (0, -1, math.inf, -math.inf, math.nan, 257, "not a number"):
            with self.subTest(megapixels=mp), self.assertRaises(ValueError):
                self.generate(megapixels=mp)
        with self.assertRaises(ValueError):
            self.generate(aspect_ratio="not a ratio")
        with self.assertRaises(ValueError):
            self.generate(latent_type="not a format")

    def test_every_format_allocates_8_and_16_mp_correctly(self):
        # Shape-only allocation avoids large pixel-space buffers in CI.
        with patch.object(latent.comfy.model_management, "intermediate_device", return_value=torch.device("meta")):
            for mp in (8, 16):
                for aspect in latent.ASPECT_RATIOS:
                    for kind, channels, factor in [(latent.LATENT_TYPE_FLUX2, 128, 16),
                                                   (latent.LATENT_TYPE_SD3, 16, 8),
                                                   (latent.LATENT_TYPE_HIDREAM, 3, 1)]:
                        with self.subTest(mp=mp, aspect=aspect, kind=kind):
                            result, width, height = self.generate(latent_type=kind, megapixels=mp,
                                aspect_ratio=aspect, batch_size=2)
                            self.assertEqual(tuple(result["samples"].shape),
                                             (2, channels, height // factor, width // factor))

    def test_real_tensors_are_empty_and_sd3_keeps_conversion_metadata(self):
        for kind in latent.LATENT_TYPES:
            result, _, _ = self.generate(latent_type=kind, megapixels=0.0625)
            self.assertEqual(result["samples"].device.type, "cpu")
            self.assertEqual(torch.count_nonzero(result["samples"]).item(), 0)
            if kind == latent.LATENT_TYPE_SD3:
                self.assertEqual(result["downscale_ratio_spacial"], 8)

    def test_sd3_respects_intermediate_dtype(self):
        with patch.object(latent.comfy.model_management, "intermediate_dtype", return_value=torch.float16):
            result, _, _ = self.generate(latent_type=latent.LATENT_TYPE_SD3, megapixels=0.0625)
            self.assertEqual(result["samples"].dtype, torch.float16)

    def test_invert_swaps_dimensions_and_latent_grid(self):
        result, width, height = self.generate(megapixels=8, aspect_ratio="16:9 (Widescreen)", invert=True)
        normal_width, normal_height = latent.megapixel_dimensions(8, "16:9 (Widescreen)")
        self.assertEqual((width, height), (normal_height, normal_width))
        self.assertEqual(tuple(result["samples"].shape[-2:]), (height // 16, width // 16))

    def test_overrides_keep_existing_independent_dimension_behavior(self):
        _, width, height = self.generate(width=640, megapixels=4)
        self.assertEqual((width, height), (640, 2048))
        _, width, height = self.generate(width=640, height=384, megapixels=16, invert=True)
        self.assertEqual((width, height), (384, 640))
        self.assertEqual(latent.resolve_dimension("", 123, "Width"), 123)
        self.assertEqual(latent.resolve_dimension(None, 123, "Width"), 123)

    def test_all_18_old_api_presets_keep_exact_sizes(self):
        self.assertEqual(len(latent.PRESETS), 18)
        with patch.object(latent.comfy.model_management, "intermediate_device", return_value=torch.device("meta")):
            for label, (old_width, old_height) in latent.PRESET_SIZES.items():
                with self.subTest(preset=label):
                    result, width, height = self.generate(preset=label, megapixels=16)
                    self.assertEqual((width, height), (old_width, old_height))
                    self.assertEqual(tuple(result["samples"].shape), (1, 128, old_height // 16, old_width // 16))

    def test_old_positional_signature_still_works(self):
        _, width, height = latent.A5Universal_latent_presets().generate(
            latent.LATENT_TYPE_FLUX2, "2MP | 16:9 | 1792 x 1024", 0, 0, True, 1)
        self.assertEqual((width, height), (1024, 1792))


if __name__ == "__main__":
    unittest.main()
