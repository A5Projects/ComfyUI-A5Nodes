import re

import torch
import torch.nn.functional as F
import comfy.model_management

from .scale_core import (
    DEFAULT_MEGAPIXELS,
    PIXELS_PER_MEGAPIXEL,
    common_required_inputs,
    ensure_bhwc,
    megapixels_to_total_pixels,
    resize_bhwc,
    resolve_dimensions,
    resolve_blank_dimensions,
    result_with_size,
)


HEX_COLOR_PATTERN = re.compile(r"^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$")


def parse_hex_color(color: str):
    match = HEX_COLOR_PATTERN.fullmatch(str(color).strip())
    if match is None:
        raise ValueError(
            f"padding_color must be a #RRGGBB or #RRGGBBAA hex color; got {color!r}"
        )
    value = match.group(1)
    return tuple(int(value[index : index + 2], 16) / 255.0 for index in (0, 2, 4))


def contain_dimensions(
    source_width: int,
    source_height: int,
    canvas_width: int,
    canvas_height: int,
):
    source_ratio = source_width / source_height
    canvas_ratio = canvas_width / canvas_height

    if source_ratio >= canvas_ratio:
        fitted_width = canvas_width
        fitted_height = max(1, min(canvas_height, round(canvas_width / source_ratio)))
    else:
        fitted_height = canvas_height
        fitted_width = max(1, min(canvas_width, round(canvas_height * source_ratio)))

    return int(fitted_width), int(fitted_height)


def padding_fill_values(color, channels: int, device, dtype):
    rgb = torch.tensor(color, device=device, dtype=dtype)
    if channels == 1:
        luminance = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722
        return luminance.reshape(1)
    if channels == 2:
        luminance = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722
        return torch.stack((luminance, torch.ones_like(luminance)))

    values = torch.ones(channels, device=device, dtype=dtype)
    values[:3] = rgb
    return values


def resize_mask(mask: torch.Tensor, width: int, height: int):
    if mask.shape[-2:] == (height, width):
        return mask
    return F.interpolate(
        mask.unsqueeze(1), size=(height, width), mode="bilinear",
        align_corners=False,
    ).squeeze(1).clamp(0.0, 1.0)


def source_mask_for_image(image: torch.Tensor, mask):
    batch, height, width, channels = image.shape
    # ComfyUI MASK values are inverted alpha: 1 is transparent/masked.
    source_mask = (
        1.0 - image[..., -1] if channels in (2, 4)
        else image.new_zeros((batch, height, width))
    )
    if mask is None:
        return source_mask

    mask = mask.to(device=image.device, dtype=image.dtype)
    if mask.ndim == 2:
        mask = mask.unsqueeze(0)
    if mask.ndim != 3 or mask.shape[0] not in (1, batch):
        raise ValueError("Mask must be HW or BHW, with one mask or one per input image.")
    mask = resize_mask(mask.clamp(0.0, 1.0), width, height)
    return torch.maximum(source_mask, mask)


def resize_with_one_sided_padding(
    image: torch.Tensor,
    canvas_width: int,
    canvas_height: int,
    upscale_method: str,
    padding_side: str,
    padding_color: str,
    source_mask: torch.Tensor,
    transparent_padding: bool,
):
    batch, source_height, source_width, channels = image.shape
    fitted_width, fitted_height = contain_dimensions(
        source_width,
        source_height,
        canvas_width,
        canvas_height,
    )
    transparent_frames = None
    if transparent_padding:
        has_transparency = source_mask.amax(dim=(1, 2)) > 0
        if has_transparency.any().item():
            # Standard Load Image splits RGB and transparency into two sockets.
            rgb = image[..., :1].expand(-1, -1, -1, 3) if channels < 3 else image[..., :3]
            image = torch.cat((rgb, (1.0 - source_mask).unsqueeze(-1)), dim=-1)
            channels = 4
            transparent_frames = has_transparency

    fitted = resize_bhwc(image, fitted_width, fitted_height, upscale_method)
    fitted_mask = (
        1.0 - fitted[..., -1] if transparent_frames is not None
        else resize_mask(source_mask, fitted_width, fitted_height)
    )

    fill_values = padding_fill_values(
        parse_hex_color(padding_color),
        channels,
        image.device,
        image.dtype,
    )
    canvas = fill_values.view(1, 1, 1, channels).expand(
        batch,
        canvas_height,
        canvas_width,
        channels,
    ).clone()
    if transparent_frames is not None:
        # A mixed batch uses RGBA throughout; opaque frames keep colored padding.
        canvas[..., -1] = (~transparent_frames).to(image.dtype).view(batch, 1, 1)
    canvas_mask = image.new_ones((batch, canvas_height, canvas_width))

    spare_width = canvas_width - fitted_width
    spare_height = canvas_height - fitted_height
    offset_x = spare_width // 2
    offset_y = spare_height // 2

    if padding_side == "right / bottom":
        offset_x = 0
        offset_y = 0
    elif padding_side == "left / top":
        offset_x = spare_width
        offset_y = spare_height

    region = (
        slice(None),
        slice(offset_y, offset_y + fitted_height),
        slice(offset_x, offset_x + fitted_width),
    )
    canvas[region] = fitted
    canvas_mask[region] = fitted_mask
    return canvas.clamp(0.0, 1.0), canvas_mask


class A5PadScaleToTotalPixels:
    """
    Scale to a target total pixel count or manual canvas size.
    Manual aspect mismatches can stretch the image or preserve it with a
    single padding strip on the selected side.
    """

    DESCRIPTION = (
        "Resize or pad an image, or generate a solid-color canvas without an "
        "image using an aspect preset or manual dimensions. Accepts a mask or "
        "embedded alpha and can extend transparent images with transparent padding. "
        "Always outputs a matching mask and an "
        "empty latent; its dimensions round up independently to multiples of 8."
    )

    @classmethod
    def INPUT_TYPES(cls):
        required = common_required_inputs()
        required.pop("image")
        legacy_pixels = required.pop("target_total_pixels")
        required.update(
            {
                "aspect_handling": (
                    ["padding", "stretch img", "transparent padding"],
                    {"default": "padding", "tooltip": "Transparent padding preserves "
                     "alpha from an RGBA image or connected mask. Opaque images "
                     "fall back to padding_color."},
                ),
                "padding_side": (
                    ["right / bottom", "center", "left / top"],
                    {"default": "right / bottom"},
                ),
                "padding_color": (
                    "COLOR",
                    {"default": "#808080", "socketless": True},
                ),
            }
        )
        return {
            "required": required,
            "optional": {
                # Both size inputs are optional so published pixel-based API
                # prompts remain valid. The frontend presents megapixels first.
                "megapixels": (
                    "FLOAT",
                    {
                        "default": DEFAULT_MEGAPIXELS,
                        "min": 4096 / PIXELS_PER_MEGAPIXEL,
                        "max": 268435456 / PIXELS_PER_MEGAPIXEL,
                        "step": 0.1,
                        "round": False,
                        "tooltip": "Target megapixels (MPx), using ComfyUI's convention: "
                        "1 MPx = 1024 x 1024 pixels. Dimensions still follow dimension_rule.",
                    },
                ),
                "image": (
                    "IMAGE",
                    {
                        "tooltip": "Optional. Without an image, an aspect preset or "
                        "manual dimension creates a canvas filled with padding_color.",
                    },
                ),
                "target_total_pixels": (
                    "INT",
                    {**legacy_pixels[1], "forceInput": True,
                     "tooltip": "Legacy total-pixel input for existing workflows. "
                     "When connected, it overrides megapixels."},
                ),
                "mask": (
                    "MASK",
                    {"tooltip": "Optional. Connect Load Image's MASK output for PNG "
                     "transparency, or supply another mask. White is masked/transparent."},
                ),
            },
        }

    RETURN_TYPES = ("IMAGE", "INT", "INT", "STRING", "LATENT", "MASK")
    RETURN_NAMES = ("image", "width", "height", "size_text", "Empty Latent", "mask")
    OUTPUT_TOOLTIPS = (
        "Resized/padded image, or a solid-color canvas when no image is supplied.",
        "Actual output image width in pixels.",
        "Actual output image height in pixels.",
        "Actual output image dimensions.",
        "Empty latent, never an image encoding. Each dimension rounds up to a "
        "multiple of 8 independently of the image. The sampler may adapt it "
        "further for the model.",
        "Image-sized mask. White marks input transparency, supplied mask regions "
        "and newly padded areas. Blank color canvases and unmasked opaque images "
        "without padding have a black mask.",
    )
    FUNCTION = "execute"
    CATEGORY = "A5/image/transform"

    def execute(
        self,
        dimension_rule,
        aspect_ratio,
        scale_policy,
        upscale_method,
        width_override,
        height_override,
        keep_aspect,
        aspect_handling,
        padding_side,
        padding_color,
        image=None,
        megapixels=DEFAULT_MEGAPIXELS,
        target_total_pixels=None,
        mask=None,
    ):
        if target_total_pixels is None:
            target_total_pixels = megapixels_to_total_pixels(megapixels)
        if image is None:
            width, height = resolve_blank_dimensions(
                target_total_pixels, dimension_rule, aspect_ratio,
                width_override, height_override,
            )
            color = torch.tensor(parse_hex_color(padding_color), dtype=torch.float32)
            output = color.view(1, 1, 1, 3).expand(1, height, width, 3).clone()
            output_mask = output.new_zeros((1, height, width))
            return self.result_with_latent(output, width, height, blank=True, mask=output_mask)

        image = ensure_bhwc(image)
        source_mask = source_mask_for_image(image, mask)
        _, source_height, source_width, _ = image.shape
        width, height, has_manual_override = resolve_dimensions(
            source_width,
            source_height,
            target_total_pixels,
            dimension_rule,
            aspect_ratio,
            scale_policy,
            width_override,
            height_override,
            keep_aspect == "on",
        )

        width_active = int(width_override or 0) > 0
        height_active = int(height_override or 0) > 0
        both_overrides = width_active and height_active
        preset_active = aspect_ratio != "disabled"
        aspect_mismatch_active = (
            preset_active
            or both_overrides
            or (has_manual_override and keep_aspect == "off")
        )
        use_padding = aspect_mismatch_active and aspect_handling in (
            "padding", "transparent padding",
        )
        if use_padding:
            output, output_mask = resize_with_one_sided_padding(
                image,
                width,
                height,
                upscale_method,
                padding_side,
                padding_color,
                source_mask,
                transparent_padding=aspect_handling == "transparent padding",
            )
        else:
            output = resize_bhwc(image, width, height, upscale_method)
            output_mask = resize_mask(source_mask, width, height)

        return self.result_with_latent(output, width, height, blank=False, mask=output_mask)

    @staticmethod
    def result_with_latent(output, width, height, blank, mask):
        latent_width = ((width + 7) // 8) * 8
        latent_height = ((height + 7) // 8) * 8
        latent = {
            "samples": torch.zeros(
                (output.shape[0], 4, latent_height // 8, latent_width // 8),
                device=comfy.model_management.intermediate_device(),
                dtype=comfy.model_management.intermediate_dtype(),
            ),
            "downscale_ratio_spacial": 8,
        }
        result = result_with_size(output, width, height)
        result["result"] += (latent, mask)
        result["ui"].update({
            "blank_image": [blank],
            "latent_width": [latent_width],
            "latent_height": [latent_height],
        })
        return result
