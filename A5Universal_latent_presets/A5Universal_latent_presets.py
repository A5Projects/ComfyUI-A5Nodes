import math

import torch
import comfy.model_management


LATENT_TYPE_FLUX2 = "Flux 2"
LATENT_TYPE_SD3 = "SD3 / Flux.1 / Qwen / Chroma"
LATENT_TYPE_HIDREAM = "HiDream-O1"

LATENT_TYPES = (
    LATENT_TYPE_FLUX2,
    LATENT_TYPE_SD3,
    LATENT_TYPE_HIDREAM,
)

# Match the scale/padding node's MPx convention. Automatic sizes use a
# 32-pixel grid, also suitable for H3 Image's spatial patching.
PIXELS_PER_MEGAPIXEL = 1024 * 1024
ASPECT_RATIOS = {
    "1:1 (Square)": (1, 1),
    "16:9 (Widescreen)": (16, 9),
    "21:9 (Ultrawide)": (21, 9),
    "3:2 (Photo)": (3, 2),
    "4:3 (Standard)": (4, 3),
    "5:4": (5, 4),
}
DEFAULT_ASPECT_RATIO = "1:1 (Square)"

# Kept for old API prompts and connected preset inputs, not shown as a
# resolution dropdown on new nodes. Saved UI workflows migrate in the JS.
PRESETS = (
    ("1MP", "1:1", 1024, 1024),
    ("1MP", "16:9", 1344, 768),
    ("1MP", "21:9", 1536, 640),
    ("1MP", "3:2", 1216, 832),
    ("1MP", "4:3", 1152, 864),
    ("1MP", "5:4", 1120, 896),
    ("2MP", "1:1", 1440, 1440),
    ("2MP", "16:9", 1792, 1024),
    ("2MP", "21:9", 2176, 928),
    ("2MP", "3:2", 1728, 1152),
    ("2MP", "4:3", 1664, 1248),
    ("2MP", "5:4", 1600, 1280),
    ("4MP", "1:1", 2048, 2048),
    ("4MP", "16:9", 2688, 1536),
    ("4MP", "21:9", 3072, 1312),
    ("4MP", "3:2", 2432, 1632),
    ("4MP", "4:3", 2304, 1728),
    ("4MP", "5:4", 2240, 1792),
)

PRESET_LABELS = tuple(
    f"{tier} | {aspect} | {width} x {height}"
    for tier, aspect, width, height in PRESETS
)
PRESET_SIZES = {
    f"{tier} | {aspect} | {width} x {height}": (width, height)
    for tier, aspect, width, height in PRESETS
}


def resolve_dimension(value, preset_value, name):
    if value is None:
        return preset_value

    if isinstance(value, str):
        value = value.strip()
        if value == "":
            return preset_value

    try:
        value = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} must be empty, 0, or a positive integer.") from exc

    return value if value > 0 else preset_value


def megapixel_dimensions(megapixels, aspect_ratio):
    megapixels = float(megapixels)
    if not math.isfinite(megapixels) or not 0 < megapixels <= 256:
        raise ValueError("Megapixels must be a positive, finite number no greater than 256.")
    if aspect_ratio not in ASPECT_RATIOS:
        raise ValueError(f"Unknown aspect ratio: {aspect_ratio}")
    rw, rh = ASPECT_RATIOS[aspect_ratio]
    area = megapixels * PIXELS_PER_MEGAPIXEL
    width = max(32, round(math.sqrt(area * rw / rh) / 32) * 32)
    height = max(32, round(math.sqrt(area * rh / rw) / 32) * 32)
    return width, height


class A5Universal_latent_presets:
    """
    A5Universal_latent_presets
    """

    DESCRIPTION = (
        "Creates an empty latent from megapixels and an aspect ratio. "
        "1 MPx = 1024 x 1024 pixels; automatic dimensions round to multiples of 32. "
        "Flux 2 also supports Flux.3. Standard ComfyUI samplers adapt the "
        "SD3-compatible option for MiniMax H3 Image. HiDream-O1 uses pixel space. "
        "Width and height values above 0 override their respective dimensions."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "latent_type": (LATENT_TYPES, {"default": LATENT_TYPE_FLUX2,
                    "tooltip": "Flux 2: also Flux.3. SD3 / Flux.1 / Qwen / Chroma: "
                    "also MiniMax H3 Image through standard ComfyUI samplers."}),
                "width": ("INT", {"default": 0, "min": 0, "max": 16384, "step": 1}),
                "height": ("INT", {"default": 0, "min": 0, "max": 16384, "step": 1}),
                "invert": ("BOOLEAN", {"default": False}),
                "batch_size": ("INT", {"default": 1, "min": 1, "max": 4096}),
            },
            # Optional so existing API prompts with only 'preset' still validate.
            "optional": {
                "megapixels": ("FLOAT", {
                    "default": 1.0, "min": 4096 / PIXELS_PER_MEGAPIXEL,
                    "max": 256.0, "step": 0.1, "round": False,
                    "tooltip": "Target MPx (1 MPx = 1024 x 1024 pixels). "
                    "Supports 8, 16, and custom values. Automatic sizes round to multiples of 32.",
                }),
                "aspect_ratio": (tuple(ASPECT_RATIOS), {"default": DEFAULT_ASPECT_RATIO,
                    "tooltip": "Use invert to swap landscape and portrait."}),
                "preset": (PRESET_LABELS, {"forceInput": True,
                    "tooltip": "Legacy preset input for existing workflows only."}),
            },
        }

    RETURN_TYPES = ("LATENT", "INT", "INT")
    RETURN_NAMES = ("latent", "width", "height")
    FUNCTION = "generate"
    CATEGORY = "Flux 2/Latents"

    def generate(self, latent_type, preset=None, width=0, height=0, invert=False,
                 batch_size=1, megapixels=1.0, aspect_ratio=DEFAULT_ASPECT_RATIO):
        if latent_type not in LATENT_TYPES:
            raise ValueError(f"Unknown latent type: {latent_type}")
        if preset is not None:
            # Do not recalculate old fixed sizes: some were deliberately rounded
            # differently from the new continuous megapixel sizing.
            preset_width, preset_height = PRESET_SIZES[preset]
        else:
            preset_width, preset_height = megapixel_dimensions(megapixels, aspect_ratio)
        width = resolve_dimension(width, preset_width, "Width")
        height = resolve_dimension(height, preset_height, "Height")

        if invert:
            width, height = height, width

        if latent_type == LATENT_TYPE_FLUX2:
            latent = torch.zeros(
                [batch_size, 128, height // 16, width // 16],
                device=comfy.model_management.intermediate_device(),
            )
            return ({"samples": latent}, width, height)

        if latent_type == LATENT_TYPE_SD3:
            latent = torch.zeros(
                [batch_size, 16, height // 8, width // 8],
                device=comfy.model_management.intermediate_device(),
                dtype=comfy.model_management.intermediate_dtype(),
            )
            return ({"samples": latent, "downscale_ratio_spacial": 8}, width, height)

        latent = torch.zeros(
            [batch_size, 3, height, width],
            device=comfy.model_management.intermediate_device(),
        )
        return ({"samples": latent}, width, height)


NODE_CLASS_MAPPINGS = {
    "A5Universal_latent_presets": A5Universal_latent_presets,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "A5Universal_latent_presets": "A5Universal_latent_presets",
}
