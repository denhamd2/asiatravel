import { useEffect, useRef, useState } from "react";
import { createWorker, OEM, PSM } from "tesseract.js";
import workerPath from "tesseract.js/dist/worker.min.js?url";
import corePath from "tesseract.js-core/tesseract-core-lstm.wasm.js?url";
import languagePath from "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url";
import "./PriceCamera.css";

const SCAN_BOX = { x: 0.04, y: 0.10, width: 0.92, height: 0.80 };
const FULL_FRAME = { x: 0, y: 0, width: 1, height: 1 };
const TRANSLATION_INTERVAL = 5000;
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function priceSample(canvas, context, region) {
  const { x, y, width, height } = region;
  context.drawImage(
    canvas, x * canvas.width, y * canvas.height, width * canvas.width, height * canvas.height,
    0, 0, 40, 24
  );
  const { data } = context.getImageData(0, 0, 40, 24);
  const pixels = Float32Array.from({ length: 40 * 24 }, (_, i) =>
    0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
  );
  const mean = pixels.reduce((sum, pixel) => sum + pixel, 0) / pixels.length;
  return pixels.map((pixel) => pixel - mean);
}

function looksLikeSamePrice(previous, current, noiseFloor = 0, tolerance = 0.60) {
  let difference = 0;
  let contrast = 0;
  for (let i = 0; i < previous.length; i++) {
    difference += Math.abs(previous[i] - current[i]);
    contrast += Math.abs(previous[i]);
  }
  return difference < Math.max(contrast * tolerance, noiseFloor * previous.length);
}

function drawGuide(video, canvas, context, maxSize) {
  const width = video.videoWidth * SCAN_BOX.width;
  const height = video.videoHeight * SCAN_BOX.height;
  const scale = Math.min(1, maxSize / Math.max(width, height));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  context.drawImage(
    video,
    video.videoWidth * SCAN_BOX.x, video.videoHeight * SCAN_BOX.y, width, height,
    0, 0, canvas.width, canvas.height
  );
}

const currencyMarks = {
  PLN: /^(?:pln|z[łlt1]|zlote)(?!\p{L})/iu,
  SGD: /^(?:sgd(?!\p{L})|s?\$)/iu,
  THB: /^(?:thb(?!\p{L})|฿)/iu,
  VND: /^(?:vnd(?!\p{L})|[₫đ])/iu,
};

const overlayFonts = {
  serif: 'Georgia, "Times New Roman", serif',
  sans: 'Arial, sans-serif',
  mono: '"Courier New", monospace',
};

let overlayMeasure;
function frameBox({ x0, y0, x1, y1, sizeHeight = y1 - y0 }, text, ratio, typography, maxRight = 1) {
  const left = SCAN_BOX.x + x0 * SCAN_BOX.width;
  const width = (x1 - x0) * SCAN_BOX.width;
  const height = (y1 - y0) * SCAN_BOX.height;
  const fontFamily = overlayFonts[typography?.family] || overlayFonts.sans;
  const fontWeight = typography?.weight === "bold" ? 700 : 400;
  const fontStyle = typography?.italic ? "italic" : "normal";
  const available = Math.max(width, maxRight - left - 0.015);
  overlayMeasure ??= document.createElement("canvas").getContext("2d");
  overlayMeasure.font = `${fontStyle} ${fontWeight} 100px ${fontFamily}`;
  const metrics = overlayMeasure.measureText(text);
  const originalSize = sizeHeight * SCAN_BOX.height * 100 / (ratio * 0.72);
  const fittedSize = available * 9400 / Math.max(1, metrics.width);
  return {
    left: `${100 * left}%`,
    top: `${100 * (SCAN_BOX.y + y0 * SCAN_BOX.height)}%`,
    minWidth: `${100 * width}%`,
    maxWidth: `${100 * available}%`,
    minHeight: `${100 * height}%`,
    fontFamily,
    fontWeight,
    fontStyle,
    fontSize: `clamp(7px, ${Math.min(originalSize, fittedSize).toFixed(3)}cqw, 54px)`,
  };
}

function textBox(lines, original) {
  const tokens = (text) => text.normalize("NFKD").toLowerCase()
    .replace(/ł/g, "l").replace(/\p{M}/gu, "").match(/\p{L}{2,}/gu) ?? [];
  const expected = new Set(tokens(original));
  if (!expected.size) return null;
  const matches = lines.map(({ words }) => words.filter(({ text }) =>
    tokens(text).some((word) => expected.has(word))
  ));
  const matching = matches.reduce((best, row) => row.length > best.length ? row : best, []);
  if (!matching.length) return null;
  return {
    x0: Math.min(...matching.map(({ box }) => box.x0)),
    y0: Math.min(...matching.map(({ box }) => box.y0)),
    x1: Math.max(...matching.map(({ box }) => box.x1)),
    y1: Math.max(...matching.map(({ box }) => box.y1)),
  };
}

function readPrices(data, currency) {
  const prices = [];
  const lines = (data.blocks ?? []).flatMap((block) =>
    block.paragraphs.flatMap((paragraph) => paragraph.lines)
  );
  const mark = currencyMarks[currency];
  for (const line of lines) {
    const candidates = [];
    let offset = 0;
    const words = line.words.map((word) => {
      const start = offset;
      offset += word.text.length + 1;
      return { ...word, start, end: offset - 1 };
    });
    const text = words.map((word) => word.text).join(" ");
    // Both comma and period are used as decimal and thousands separators on tags.
    const numbers = text.matchAll(/\d{1,3}(?:[ .,'’]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/g);
    for (const match of numbers) {
      const end = match.index + match[0].length;
      const priceWords = words.filter((word) => word.start < end && word.end > match.index);
      if (!priceWords.length || priceWords.some((word) => word.confidence < 55)) continue;
      const before = text.slice(0, match.index);
      const trailing = text.slice(end);
      const after = trailing.trimStart();
      const hasPrefix = before.trimEnd().match(/(?:^|\s)(?:PLN|SGD|THB|VND|z[łlt1]|S?\$|฿|[₫đ])$/iu);
      const marked = mark?.test(after) || (hasPrefix && mark?.test(hasPrefix[0].trim()));
      const scheduleLine = /\b(?:godz(?:ina)?|premiera|listopad|grudzie[nń]|stycze[nń]|lutego)\b|\d\s*[:/]\s*\d|\d{1,2}\s*\.\s*\d{1,2}\s*\.\s*\d/i.test(text);
      const ticketPrice = currency === "PLN" && /\b(?:bilet\p{L}*|normalny|ulgowy|wstęp)\b/iu.test(before) &&
        /^(?:z[łlt1i]?)?\s*$/iu.test(after);
      if ((!marked && (scheduleLine || /[\p{L}\d]$/u.test(before) ||
          /[.:/-]\s*$/.test(before) || /^[.:/-]/.test(after) ||
          (/\p{L}/u.test(text) && !ticketPrice && !/[.,]\d{2}$/.test(match[0])))) ||
          /^(?:%|[€£¥]|(?:kg|g|ml|l|cm|mm|mg|szt|pcs|pack|eur|usd)\b)/i.test(after)) continue;
      const normalized = match[0]
        .replace(/[ '’]/g, "")
        .replace(/[.,](?=\d{3}(?:\D|$))/g, "")
        .replace(",", ".");
      const value = Number(normalized);
      if (!Number.isFinite(value) || value <= 0) continue;
      const rank = marked || ticketPrice ? 2 : normalized.includes(".") ? 1 : 0;
      candidates.push({ value, rank, box: {
        x0: Math.min(...priceWords.map(({ bbox }) => bbox.x0)),
        x1: Math.max(...priceWords.map(({ bbox }) => bbox.x1)),
        y0: Math.min(...priceWords.map(({ bbox }) => bbox.y0)),
        y1: Math.max(...priceWords.map(({ bbox }) => bbox.y1)),
      } });
    }
    candidates.sort((a, b) => b.rank - a.rank);
    const [best, next] = candidates;
    if (best && (best.rank !== next?.rank || best.value === next.value)) prices.push(best);
    else prices.push(...candidates.filter(({ rank }) => rank === 2));
  }
  // A repeated price column gives context when OCR drops a unit on a description line.
  const explicit = prices.filter(({ rank }) => rank > 0);
  const alignment = 12;
  const priceColumns = explicit.filter((price) => explicit.some((other) =>
    other !== price && Math.abs(other.box.x1 - price.box.x1) <= alignment
  ));
  const singleNumber = prices.length === 1 && !lines.some((line) =>
    line.words.some(({ text }) => /\p{L}{2,}/u.test(text))
  );
  return prices.filter(({ rank, box }) => rank > 0 || singleNumber ||
    priceColumns.some((price) => Math.abs(price.box.x1 - box.x1) <= alignment)
  );
}

function cameraError(error) {
  if (error?.name === "NotAllowedError") return "Allow camera access in your browser and try again.";
  if (error?.name === "NotFoundError") return "No camera was found on this device.";
  if (error?.name === "NotReadableError") return "The camera is busy. Close other apps using it and try again.";
  return "Couldn’t start the price scanner. Try again.";
}

export default function PriceCamera({ currency, ratePerUnit, onClose }) {
  const dialogRef = useRef(null);
  const videoRef = useRef(null);
  const [aspectRatio, setAspectRatio] = useState(null);
  const [readings, setReadings] = useState([]);
  const [status, setStatus] = useState("Opening camera…");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [translation, setTranslation] = useState(null);
  const [textLines, setTextLines] = useState([]);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = 40;
    sampleCanvas.height = 24;
    const sampleContext = sampleCanvas.getContext("2d", { willReadFrequently: true });
    const abort = new AbortController();
    let stream;
    let worker;
    let timer;
    let stopped = false;
    let trackedPrices = [];
    let translationRequest;
    let scene;
    let submittedScene;
    let stableFrames = 0;
    let translationAttempts = 0;
    let needsRetry = false;
    let lastTranslationAt = -Infinity;

    const clearTranslation = () => {
      translationRequest?.abort();
      translationRequest = null;
      scene = null;
      submittedScene = null;
      stableFrames = 0;
      translationAttempts = 0;
      needsRetry = false;
      setTranslation(null);
      setTextLines([]);
    };

    const translateScene = async () => {
      const request = new AbortController();
      translationRequest = request;
      lastTranslationAt = performance.now();
      translationAttempts++;
      needsRetry = false;
      setTranslation({ pending: true });
      const timeout = setTimeout(() => request.abort(), 40000);
      try {
        const capture = document.createElement("canvas");
        drawGuide(video, capture, capture.getContext("2d"), 1200);
        const image = await new Promise((resolve) => capture.toBlob(resolve, "image/jpeg", 0.88));
        if (request.signal.aborted) return;
        if (!image) throw new Error("Cannot capture tag");
        const response = await fetch("/api/translate-tag", {
          method: "POST",
          headers: { "Content-Type": "image/jpeg" },
          body: image,
          signal: request.signal,
        });
        const result = await response.json().catch(() => null);
        if (translationRequest !== request) return;
        if (response.ok && result?.english) setTranslation(result);
        else {
          needsRetry = translationAttempts < 2;
          setTranslation({ error: response.status === 422
            ? "No readable text yet. Move closer and avoid reflections."
            : "Translation unavailable. Price scanning is still active." });
        }
      } catch {
        if (translationRequest === request) {
          needsRetry = translationAttempts < 2;
          setTranslation({ error: "Translation unavailable. Price scanning is still active." });
        }
      } finally {
        clearTimeout(timeout);
        if (translationRequest === request) translationRequest = null;
      }
    };

    const checkTranslationScene = () => {
      const current = priceSample(canvas, sampleContext, FULL_FRAME);
      if (!scene || !looksLikeSamePrice(scene, current, 4, 0.78)) {
        scene = current;
        stableFrames = 1;
        return;
      }
      stableFrames++;
      if (stableFrames < 2) return;
      const sameSubmission = submittedScene && looksLikeSamePrice(submittedScene, current, 4, 0.78);
      if (sameSubmission && !needsRetry) return;
      if (submittedScene && !sameSubmission) {
        translationRequest?.abort();
        translationRequest = null;
        submittedScene = null;
        translationAttempts = 0;
        needsRetry = false;
        setTranslation(null);
      }
      const contrast = current.reduce((sum, pixel) => sum + Math.abs(pixel), 0) / current.length;
      if (contrast < 5 || performance.now() - lastTranslationAt < TRANSLATION_INTERVAL) return;
      submittedScene = current;
      void translateScene();
    };

    const clearReading = () => {
      trackedPrices = [];
      setReadings([]);
    };

    const stop = () => {
      stopped = true;
      abort.abort();
      translationRequest?.abort();
      translationRequest = null;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
      worker?.terminate();
    };

    const fail = (reason) => {
      if (stopped) return;
      stop();
      setReadings([]);
      setTranslation(null);
      setError(reason);
    };

    const scan = async () => {
      try {
        if (!document.hidden && video.readyState >= 2) {
          drawGuide(video, canvas, context, 960);
          checkTranslationScene();
          const { data } = await worker.recognize(canvas, {}, { blocks: true });
          if (stopped) return;
          const normalizeBox = ({ x0, y0, x1, y1 }) => ({
            x0: x0 / canvas.width, y0: y0 / canvas.height,
            x1: x1 / canvas.width, y1: y1 / canvas.height,
          });
          const lines = (data.blocks ?? []).flatMap(({ paragraphs }) =>
            paragraphs.flatMap(({ lines }) => lines)
          );
          if (!document.hidden) setTextLines(lines.map(({ words }) => ({
            words: words.map(({ bbox, text }) => ({ text, box: normalizeBox(bbox) })),
          })));
          const prices = readPrices(data, currency);
          if (document.hidden) {
            clearReading();
          } else {
            const previousPrices = trackedPrices;
            trackedPrices = prices.map(({ value, box }) => {
              const { x0, x1, y0, y1 } = box;
              const x = Math.max(0, (x0 - 8) / canvas.width);
              const y = Math.max(0, (y0 - 8) / canvas.height);
              const region = {
                x, y,
                width: Math.min(1, (x1 + 8) / canvas.width) - x,
                height: Math.min(1, (y1 + 8) / canvas.height) - y,
              };
              return { value, box: normalizeBox(box), region, sample: priceSample(canvas, sampleContext, region), missed: 0 };
            });
            for (const previous of previousPrices) {
              const replaced = trackedPrices.some(({ box }) =>
                box.x0 < previous.box.x1 && box.x1 > previous.box.x0 &&
                box.y0 < previous.box.y1 && box.y1 > previous.box.y0
              );
              if (replaced) continue;
              const current = priceSample(canvas, sampleContext, previous.region);
              const missed = looksLikeSamePrice(previous.sample, current) ? 0 : previous.missed + 1;
              if (missed < 2) trackedPrices.push({ ...previous, missed });
            }
            setReadings(trackedPrices);
          }
        }
        timer = setTimeout(scan, 300);
      } catch {
        fail("Couldn’t read the camera feed. Try again.");
      }
    };

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        fail("Camera access requires HTTPS and a browser that supports it.");
        return;
      }
      try {
        const camera = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        });
        if (stopped) {
          camera.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = camera;
        stream.getVideoTracks().forEach((track) => {
          track.addEventListener("ended", () => fail("Camera access ended. Try again."), { signal: abort.signal });
        });
        video.srcObject = stream;
        await video.play();
        if (stopped) return;
        setStatus("Loading price scanner…");

        const scanner = await createWorker("eng", OEM.LSTM_ONLY, {
          workerPath,
          corePath,
          langPath: new URL(".", new URL(languagePath, location.href)).href,
          workerBlobURL: false,
          errorHandler: () => fail("Couldn’t load the price scanner. Try again."),
        });
        if (stopped) {
          scanner.terminate();
          return;
        }
        worker = scanner;
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
        if (stopped) return;
        setStatus("");
        scan();
      } catch (reason) {
        fail(cameraError(reason));
      }
    };

    const stopOnPageHide = () => fail("Camera paused. Try again to resume scanning.");
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        clearReading();
        clearTranslation();
      }
    }, { signal: abort.signal });
    window.addEventListener("pagehide", stopOnPageHide, { signal: abort.signal });
    timer = setTimeout(start, 0);
    return stop;
  }, [attempt, currency]);

  const retry = () => {
    setError("");
    setTranslation(null);
    setStatus("Opening camera…");
    setAspectRatio(null);
    setAttempt(attempt + 1);
  };

  const englishRows = translation?.english?.split("\n") ?? [];
  const originalRows = translation?.original?.split("\n") ?? [];
  const translatedItems = translation?.items ?? englishRows.map((english, index) => ({
    english,
    original: originalRows.length === englishRows.length ? originalRows[index] : "",
    box: englishRows.length === 1 ? translation.box : null,
  }));
  const positionText = (item) => ({
    ...item, box: (item.original && textBox(textLines, item.original)) || item.box,
  });
  const translatedRows = translatedItems.flatMap((item) => {
    const name = positionText(item);
    if (!item.description) return [name];
    const originalLines = item.description.original.split("\n");
    const englishLines = item.description.english.split("\n");
    const sections = originalLines.length > 1 && originalLines.length === englishLines.length
      ? originalLines.map((original, index) => ({
        original, english: englishLines[index], typography: item.description.typography,
      }))
      : [item.description];
    const descriptions = sections.map((section) => {
      const description = positionText(section);
      if (description.box && name.box) {
        description.box = {
          ...description.box,
          sizeHeight: Math.min(description.box.y1 - description.box.y0, (name.box.y1 - name.box.y0) * 0.9),
        };
      }
      return description;
    });
    return [name, ...descriptions];
  });
  const priceStyles = translatedRows.filter(({ box, priceTypography }) => box && priceTypography);
  const ratio = aspectRatio ?? 4 / 3;

  return (
    <dialog
      ref={dialogRef}
      className="price-camera"
      aria-labelledby="camera-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
    >
      <div className="price-camera-inner">
        <header className="price-camera-header">
          <h2 id="camera-title">Camera prices</h2>
          <button type="button" onClick={onClose}>Close camera</button>
        </header>
        <p>Hold printed text and {currency} prices inside the frame for automatic translation and conversion.</p>
        <div className="price-camera-feed" style={{
          "--camera-ratio": aspectRatio ?? 4 / 3,
          aspectRatio: aspectRatio ?? "4 / 3",
        }}>
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            aria-label="Live camera view"
            onResize={(event) => {
              const video = event.currentTarget;
              if (video.videoWidth && video.videoHeight) setAspectRatio(video.videoWidth / video.videoHeight);
            }}
          />
          {!error && <div className="price-camera-guide" aria-hidden="true" style={{
            left: `${SCAN_BOX.x * 100}%`,
            top: `${SCAN_BOX.y * 100}%`,
            width: `${SCAN_BOX.width * 100}%`,
            height: `${SCAN_BOX.height * 100}%`,
          }} />}
          {readings.map((reading, index) => {
            const price = `≈ ${euro.format(reading.value * ratePerUnit)}`;
            const styleRow = priceStyles.find(({ box }) =>
              Math.abs(box.y0 - reading.box.y0) < Math.max(0.035, reading.box.y1 - reading.box.y0)
            );
            return (
              <div key={index} className="price-camera-overlay" role="status"
                style={frameBox(reading.box, price, ratio, styleRow?.priceTypography || { weight: "bold" })}>
                {price}
                <small className="price-camera-original">{reading.value.toLocaleString("en-IE")} {currency}</small>
              </div>
            );
          })}
          {translatedRows.map(({ english, box, typography }, index) => {
            if (!box) return null;
            const priceToRight = readings.find((reading) => reading.box.x0 >= box.x1 &&
              reading.box.y0 < box.y1 && reading.box.y1 > box.y0);
            const right = priceToRight ? SCAN_BOX.x + priceToRight.box.x0 * SCAN_BOX.width : 1;
            return (
              <div key={index} className="price-camera-overlay price-camera-translation-overlay" role="status" lang="en"
                style={frameBox(box, english, ratio, typography, right)}>
                {english}
              </div>
            );
          })}
          {translatedRows.some(({ box }) => !box) && (
            <div className="price-camera-unplaced" role="status" lang="en" aria-label="Translation without a text position">
              {translatedRows.filter(({ box }) => !box).map(({ english }, index) => <div key={index}>{english}</div>)}
            </div>
          )}
        </div>
        {error ? (
          <div className="price-camera-error">
            <p role="alert">{error}</p>
            <button type="button" onClick={retry}>Try again</button>
          </div>
        ) : (
          <>
            <p role="status">{status || (readings.length ? "" : "Move closer and keep the prices inside the frame.")}</p>
            {translation?.pending && <p role="status">Translating tag…</p>}
            {translation?.error && <p role="status">{translation.error}</p>}
            <small>Translation sends a cropped image from inside the frame.</small>
          </>
        )}
      </div>
    </dialog>
  );
}
