import { useEffect, useRef, useState } from "react";
import { createWorker, OEM, PSM } from "tesseract.js";
import workerPath from "tesseract.js/dist/worker.min.js?url";
import corePath from "tesseract.js-core/tesseract-core-lstm.wasm.js?url";
import languagePath from "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url";
import "./PriceCamera.css";

const SCAN_BOX = { x: 0.09, y: 0.36, width: 0.82, height: 0.28 };
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function readPrice(data) {
  // A single tag can use either decimal separator and may include grouped thousands.
  const numbers = data.text.match(/\d{1,3}(?:[ .,'’]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/g);
  if (data.confidence < 65 || numbers?.length !== 1) return null;

  const normalized = numbers[0]
    .replace(/[ '’]/g, "")
    .replace(/[.,](?=\d{3}(?:\D|$))/g, "")
    .replace(",", ".");
  const value = Number(normalized);
  const line = data.blocks?.[0]?.paragraphs?.[0]?.lines?.[0];
  return value > 0 && line ? { value, box: line.bbox } : null;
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
  const [reading, setReading] = useState(null);
  const [status, setStatus] = useState("Opening camera…");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const abort = new AbortController();
    let stream;
    let worker;
    let timer;
    let stopped = false;

    const stop = () => {
      stopped = true;
      abort.abort();
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
      worker?.terminate();
    };

    const fail = (reason) => {
      if (stopped) return;
      stop();
      setReading(null);
      setError(reason);
    };

    const scan = async () => {
      try {
        if (!document.hidden && video.readyState >= 2) {
          const width = video.videoWidth * SCAN_BOX.width;
          const height = video.videoHeight * SCAN_BOX.height;
          const scale = Math.min(1, 640 / Math.max(width, height));
          canvas.width = Math.round(width * scale);
          canvas.height = Math.round(height * scale);
          context.drawImage(
            video,
            video.videoWidth * SCAN_BOX.x, video.videoHeight * SCAN_BOX.y, width, height,
            0, 0, canvas.width, canvas.height
          );
          const { data } = await worker.recognize(canvas, {}, { blocks: true });
          if (stopped) return;
          const found = readPrice(data);
          setReading(found && !document.hidden ? {
            value: found.value,
            x: SCAN_BOX.x + SCAN_BOX.width * (found.box.x0 + found.box.x1) / (2 * canvas.width),
            y: SCAN_BOX.y + SCAN_BOX.height * found.box.y0 / canvas.height,
          } : null);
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
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
        if (stopped) return;
        setStatus("");
        scan();
      } catch (reason) {
        fail(cameraError(reason));
      }
    };

    const clearReading = () => setReading(null);
    const stopOnPageHide = () => fail("Camera paused. Try again to resume scanning.");
    document.addEventListener("visibilitychange", clearReading, { signal: abort.signal });
    window.addEventListener("pagehide", stopOnPageHide, { signal: abort.signal });
    timer = setTimeout(start, 0);
    return stop;
  }, [attempt]);

  const retry = () => {
    setError("");
    setStatus("Opening camera…");
    setAspectRatio(null);
    setAttempt(attempt + 1);
  };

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
        <p>Center one {currency} price in the frame and hold steady.</p>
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
          {reading && <div className="price-camera-overlay" role="status" style={{
            left: `${Math.min(78, Math.max(22, reading.x * 100))}%`,
            top: `${reading.y * 100}%`,
          }}>
            ≈ {euro.format(reading.value * ratePerUnit)}
            <small>{reading.value.toLocaleString("en-IE")} {currency}</small>
          </div>}
        </div>
        {error ? (
          <div className="price-camera-error">
            <p role="alert">{error}</p>
            <button type="button" onClick={retry}>Try again</button>
          </div>
        ) : (
          <p role="status">{status || (reading ? "" : "Looking for a price…")}</p>
        )}
      </div>
    </dialog>
  );
}
