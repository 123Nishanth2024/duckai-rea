#!/usr/bin/env python
"""Detect ducks/geese in images using local ONNX inference (no network required).

Only distinguishes ducks/geese from other objects, without identifying breeds.

Usage:
    python duck_check.py image1.jpg image2.png
    python duck_check.py ~/duck_img
    python duck_check.py ~/duck_img --threshold 0.2 --topk 5
"""

import argparse
import json
import sys
import warnings
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

warnings.filterwarnings("ignore")

import onnxruntime as ort

DUCK_CLASSES = {"drake", "red-breasted merganser", "goose", "American coot", "black swan"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".heic"}


def load_labels(path):
    with open(path, encoding="utf-8") as f:
        return [line.strip() for line in f if line.strip()]


def preprocess(img):
    img = ImageOps.exif_transpose(img).convert("RGB")
    w, h = img.size
    scale = 256 / min(w, h)
    img = img.resize((round(w * scale), round(h * scale)), Image.BILINEAR)
    w, h = img.size
    left, top = (w - 224) // 2, (h - 224) // 2
    img = img.crop((left, top, left + 224, top + 224))
    x = np.asarray(img, dtype=np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    x = (x - mean) / std
    return np.transpose(x, (2, 0, 1))[None, ...].astype(np.float32)


def softmax(z):
    z = z - z.max()
    e = np.exp(z)
    return e / e.sum()


def collect(paths):
    files = []
    for p in paths:
        p = Path(p).expanduser()
        if p.is_dir():
            files.extend(sorted(q for q in p.rglob("*") if q.suffix.lower() in IMAGE_EXTS))
        elif p.is_file():
            files.append(p)
        else:
            raise FileNotFoundError(f"Path does not exist: {p}")
    return files


def main():
    here = Path(__file__).resolve().parent
    ap = argparse.ArgumentParser(description="Detect ducks/geese in images")
    ap.add_argument("paths", nargs="+", help="Image files or directories")
    ap.add_argument("--threshold", type=float, default=0.2, help="Confidence threshold for ducks/geese (default: 0.2)")
    ap.add_argument("--topk", type=int, default=5, help="Print the top k classes (default: 5)")
    ap.add_argument("--json", action="store_true", help="Output JSON Lines for programmatic use")
    ap.add_argument("--tta", action="store_true", help="Rotation augmentation: use the highest confidence at 0/90/180/270 degrees")
    ap.add_argument("--threads", type=int, default=4, help="Number of CPU threads (default: 4)")
    ap.add_argument("--model", default=str(here / "mobilenetv2-7.onnx"))
    ap.add_argument("--labels", default=str(here / "imagenet_classes.txt"))
    args = ap.parse_args()

    labels = load_labels(args.labels)
    duck_idx = [i for i, name in enumerate(labels) if name in DUCK_CLASSES]

    so = ort.SessionOptions()
    so.intra_op_num_threads = args.threads
    so.log_severity_level = 3
    sess = ort.InferenceSession(args.model, so, providers=["CPUExecutionProvider"])
    input_name = sess.get_inputs()[0].name

    files = collect(args.paths)
    if not files:
        print("No images found", file=sys.stderr)
        return 2

    for path in files:
        try:
            img = Image.open(path)
            img.load()
        except Exception as e:
            print(f"Cannot read {path}: {e}", file=sys.stderr)
            return 1

        if args.tta:
            best = None
            for ang in (0, 90, 180, 270):
                im = img if ang == 0 else img.rotate(ang, expand=True)
                p = softmax(sess.run(None, {input_name: preprocess(im)})[0][0])
                dp = float(p[duck_idx].sum())
                if best is None or dp > best[0]:
                    best = (dp, p)
            duck_prob, probs = best
        else:
            probs = softmax(sess.run(None, {input_name: preprocess(img)})[0][0])
            duck_prob = float(probs[duck_idx].sum())
        order = np.argsort(-probs)[: args.topk]

        is_duck = duck_prob >= args.threshold
        if args.json:
            print(json.dumps(
                {
                    "path": str(path),
                    "duck": is_duck,
                    "confidence": round(duck_prob, 4),
                    "top": [
                        {"label": labels[i], "prob": round(float(probs[i]), 4)}
                        for i in order
                    ],
                },
                ensure_ascii=False,
            ))
            continue

        verdict = "Duck/goose" if is_duck else "Not a duck/goose"
        print(f"[{verdict}] Duck/goose confidence {duck_prob * 100:.1f}%  {path}")
        print("   Top{}: {}".format(
            args.topk,
            ", ".join(f"{labels[i]} {probs[i] * 100:.1f}%" for i in order),
        ))

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
