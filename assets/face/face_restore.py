"""脸锁：把「原图的脸」放回「编辑后的图」上。

用法（由插件 capability/faceLock.js 调起）：
  python face_restore.py detect <img>
  python face_restore.py restore <orig> <edit> <out>

为什么要有它：Qwen-Image 2.1 编辑会保住背景、姿势、霓虹招牌，但脸会「年轻化」
（实测五官/下颌漂移）。编辑前后脸框位置一模一样（1024 宽图上都是 x≈471 y≈83 w=63），
所以把原图的脸按同位置贴回去，能得到「脸 100% 是原图」+「衣服已改」的成片。
"""

import json
import os
import sys

import cv2
import numpy as np

CASCADE_CANDIDATES = [
    r"D:\AI\ComfyUI\ComfyUI\ComfyUI\custom_nodes\was-ns\res\haarcascade_frontalface_alt2.xml",
    r"D:\AI\ComfyUI\ComfyUI\custom_nodes\was-ns\res\haarcascade_frontalface_alt2.xml",
]



def imread_u(path):
    """Windows 上路径带中文时 cv2.imread 会静默失败 —— 走字节流解码。"""
    data = np.fromfile(path, dtype=np.uint8)
    if data.size == 0:
        return None
    return cv2.imdecode(data, cv2.IMREAD_COLOR)


def imwrite_u(path, img):
    ok, buf = cv2.imencode(os.path.splitext(path)[1] or ".png", img)
    if not ok:
        return False
    buf.tofile(path)
    return True


def cascade():
    for p in CASCADE_CANDIDATES:
        if os.path.exists(p):
            c = cv2.CascadeClassifier(p)
            if not c.empty():
                return c
    raise SystemExit(json.dumps({"ok": False, "error": "找不到 haarcascade（was-ns 里应该有）"}))


def detect(img):
    h, w = img.shape[:2]
    scale = 1024.0 / w if w > 1024 else 1.0
    small = cv2.resize(img, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    faces = cascade().detectMultiScale(gray, 1.1, 5, minSize=(50, 50))
    if not len(faces):
        return None
    # 取最大的一张脸，换算回原图坐标
    x, y, fw, fh = sorted(faces.tolist(), key=lambda b: b[2] * b[3], reverse=True)[0]
    return [int(x / scale), int(y / scale), int(fw / scale), int(fh / scale)]


def restore(orig_path, edit_path, out_path, grow=0.55, feather=0.22):
    edit = imread_u(edit_path)
    orig = imread_u(orig_path)
    if edit is None or orig is None:
        raise SystemExit(json.dumps({"ok": False, "error": "图片读不到"}))
    H, W = edit.shape[:2]
    # 比例不一致时不能硬拉（脸会被拉歪，贴回去像鬼）：先按编辑图的宽高比居中裁，再缩放。
    oh, ow = orig.shape[:2]
    if abs(ow / oh - W / H) > 0.01:
        k = max(W / ow, H / oh)
        rw, rh = max(W, int(round(ow * k))), max(H, int(round(oh * k)))
        cropped = cv2.resize(orig, (rw, rh), interpolation=cv2.INTER_LANCZOS4)
        x0c, y0c = (rw - W) // 2, (rh - H) // 2
        orig = cropped[y0c:y0c + H, x0c:x0c + W]
    else:
        orig = cv2.resize(orig, (W, H), interpolation=cv2.INTER_LANCZOS4)
    box = detect(orig)
    if box is None:
        imwrite_u(out_path, edit)
        return {"ok": True, "face": False, "reason": "没检出人脸，原样返回"}
    x, y, w, h = box
    ex, ey = int(w * grow), int(h * grow)
    x0, y0 = max(0, x - ex), max(0, y - ey)
    x1, y1 = min(W, x + w + ex), min(H, y + h + ey)
    alpha = np.zeros((H, W), np.uint8)
    cv2.ellipse(
        alpha,
        ((x0 + x1) // 2, (y0 + y1) // 2),
        (max(8, (x1 - x0) // 2), max(8, (y1 - y0) // 2)),
        0, 0, 360, 255, -1,
    )
    k = max(3, int(min(W, H) * feather) | 1)
    alpha = cv2.GaussianBlur(alpha, (k, k), 0)
    a = (alpha.astype(np.float32) / 255.0)[..., None]
    out = (orig.astype(np.float32) * a + edit.astype(np.float32) * (1 - a)).astype(np.uint8)
    imwrite_u(out_path, out)
    return {"ok": True, "face": True, "box": [x0, y0, x1, y1], "size": [W, H]}


def main():
    argv = sys.argv[1:]
    if not argv:
        raise SystemExit(json.dumps({"ok": False, "error": "用法: detect|restore"}))
    cmd = argv[0]
    if cmd == "detect":
        img = imread_u(argv[1])
        if img is None:
            raise SystemExit(json.dumps({"ok": False, "error": "图片读不到"}))
        box = detect(img)
        return print(json.dumps({"ok": True, "box": box, "size": [img.shape[1], img.shape[0]]}))
    if cmd == "restore":
        return print(json.dumps(restore(argv[1], argv[2], argv[3])))
    raise SystemExit(json.dumps({"ok": False, "error": f"未知命令 {cmd}"}))


if __name__ == "__main__":
    main()
