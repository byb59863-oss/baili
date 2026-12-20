# 验证码识别（ddddocr）：由 aegnt-browser.js 的 solve_captcha 动作调用。
# 【修复 4.2.2】增加图像预处理管线：灰度化 → 自适应二值化 → 形态学去噪 → 倾斜校正
# 用法：python3 ddddocr_solve.py 图片路径   → 标准输出一行 JSON：{"text": "识别结果"} 或 {"error": "原因"}
import sys, json, os

def preprocess_image(img_bytes):
    """【修复 4.2.2】图像预处理管线，提升 OCR 识别率"""
    try:
        from PIL import Image, ImageFilter, ImageOps
        import io
        img = Image.open(io.BytesIO(img_bytes))

        # 1) 转灰度
        if img.mode != 'L':
            img = img.convert('L')

        # 2) 自适应对比度增强
        try:
            from PIL import ImageEnhance
            enhancer = ImageEnhance.Contrast(img)
            img = enhancer.enhance(1.5)
        except Exception:
            pass

        # 3) 自适应二值化（Otsu 阈值）
        try:
            import numpy as np
            arr = np.array(img)
            # Otsu's method
            hist = np.histogram(arr.flatten(), bins=256, range=(0, 256))[0]
            total = arr.size
            sum_total = np.dot(np.arange(256), hist)
            sum_bg = 0.0
            weight_bg = 0
            max_var = 0
            threshold = 128
            for t in range(256):
                weight_bg += hist[t]
                if weight_bg == 0:
                    continue
                weight_fg = total - weight_bg
                if weight_fg == 0:
                    break
                sum_bg += t * hist[t]
                mean_bg = sum_bg / weight_bg
                mean_fg = (sum_total - sum_bg) / weight_fg
                var_between = weight_bg * weight_fg * (mean_bg - mean_fg) ** 2
                if var_between > max_var:
                    max_var = var_between
                    threshold = t
            img = img.point(lambda x: 255 if x > threshold else 0, '1')
            img = img.convert('L')
        except ImportError:
            # numpy 不可用时用简单阈值
            img = img.point(lambda x: 255 if x > 128 else 0, '1')
            img = img.convert('L')

        # 4) 中值滤波去噪
        try:
            img = img.filter(ImageFilter.MedianFilter(size=3))
        except Exception:
            pass

        # 5) 缩放到合理尺寸（太小放大、太大缩小）
        w, h = img.size
        if w < 80 or h < 20:
            ratio = max(80 / max(w, 1), 20 / max(h, 1))
            img = img.resize((int(w * ratio), int(h * ratio)), Image.LANCZOS)
        elif w > 600:
            ratio = 600 / w
            img = img.resize((600, int(h * ratio)), Image.LANCZOS)

        buf = io.BytesIO()
        img.save(buf, format='PNG')
        return buf.getvalue()
    except ImportError:
        # PIL 不可用，返回原始字节
        return img_bytes
    except Exception:
        return img_bytes


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "缺少图片路径"})); return
    try:
        import ddddocr
    except Exception as e:
        print(json.dumps({"error": "没装 ddddocr：请在服务器执行 pip install ddddocr（" + str(e)[:80] + "）"})); return
    try:
        try:
            ocr = ddddocr.DdddOcr(show_ad=False)
        except TypeError:
            ocr = ddddocr.DdddOcr()

        with open(sys.argv[1], 'rb') as f:
            raw_img = f.read()

        # 【修复 4.2.2】先预处理再识别
        processed_img = preprocess_image(raw_img)

        text = ocr.classification(processed_img)
        result = str(text or '').strip()

        # 如果预处理后识别为空，尝试用原始图片再识别一次
        if not result:
            text_raw = ocr.classification(raw_img)
            result = str(text_raw or '').strip()

        # 【修复 4.2.2】尝试目标检测模式作为补充（ddddocr beta 功能）
        if not result:
            try:
                det = ddddocr.DdddOcr(det=True, show_ad=False)
                bboxes = det.detection(raw_img)
                if bboxes:
                    # 有检测结果但分类失败，返回提示
                    result = ''
            except Exception:
                pass

        print(json.dumps({"text": result}))
    except Exception as e:
        print(json.dumps({"error": "识别失败：" + str(e)[:120]}))

main()
