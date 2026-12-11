"use client";

import { useEffect, useRef } from "react";
import * as PIXI from "pixi.js";
import { install } from "@pixi/unsafe-eval";
install(PIXI);
import { setExpression } from "../animation/ExpressionController";
import { playEmotion } from "../animation/AnimationController";
import { startIdleBehavior, stopIdleBehavior } from "../animation/IdleBehavior";

type Emotion =
  | "idle"
  | "happy"
  | "shy"
  | "caring"
  | "excited"
  | "thinking"
  | "sad";

type Props = {
  emotion?: Emotion;
  speaking?: boolean;
  audioLevel?: number;
};

function setSafe(core: any, id: string, value: number, weight = 1) {
  if (!core || typeof core.setParameterValueById !== "function") return;

  try {
    core.setParameterValueById(id, value, weight);
  } catch {
    // ignore missing params
  }
}

export default function AnimeCharacter({
  emotion = "idle",
  speaking = false,
  audioLevel = 0,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const appRef = useRef<PIXI.Application | null>(null);
  const modelRef = useRef<any>(null);
  const coreRef = useRef<any>(null);
  const blinkIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const blinkTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function startBlinking(core: any) {
    if (!core) return;

    if (blinkIntervalRef.current) {
      clearInterval(blinkIntervalRef.current);
    }

    blinkIntervalRef.current = setInterval(() => {
      setSafe(core, "ParamEyeLOpen", 0, 1);
      setSafe(core, "ParamEyeROpen", 0, 1);

      blinkTimeoutRef.current = setTimeout(() => {
        setSafe(core, "ParamEyeLOpen", 1, 1);
        setSafe(core, "ParamEyeROpen", 1, 1);
      }, 120);
    }, 3500);
  }

  function applyEmotion(core: any, model: any, currentEmotion: Emotion) {
    if (!core || !model) return;

    setExpression(core, currentEmotion);
    playEmotion(model, currentEmotion);
  }

  useEffect(() => {
    let destroyed = false;
    let resizeHandler: (() => void) | null = null;
    let localApp: PIXI.Application | null = null;
    let appDestroyed = false;

    const destroyApp = () => {
      if (!localApp || appDestroyed) return;
      appDestroyed = true;
      localApp.destroy(true, {
        children: true,
        texture: true,
        baseTexture: true,
      });
    };

    async function init() {
      try {
        let attempts = 0;
        while (!(window as any).Live2DCubismCore && attempts < 40) {
          if (destroyed) return;
          await new Promise(resolve => setTimeout(resolve, 50));
          attempts++;
        }

        if (!(window as any).Live2DCubismCore) {
          console.error("Live2D Cubism runtime missing after wait");
          return;
        }

        if (!containerRef.current) return;

        const { Live2DModel } = await import("pixi-live2d-display/cubism4");
        const container = containerRef.current;

        const app = new PIXI.Application({
          width: container.clientWidth || 800,
          height: container.clientHeight || 800,
          backgroundAlpha: 0,
          antialias: true,
          autoDensity: true,
          resolution: Math.min(window.devicePixelRatio || 1, 2),
        });
        localApp = app;

        if (destroyed) {
          destroyApp();
          return;
        }

        appRef.current = app;
        container.innerHTML = "";
        container.appendChild(app.view as HTMLCanvasElement);

        const model = await Live2DModel.from("/live2d/haru/Haru.model3.json");

        if (destroyed) {
          model.destroy?.({ children: true, texture: true, baseTexture: true });
          destroyApp();
          return;
        }

        modelRef.current = model;
        app.stage.addChild(model);

        const core = model?.internalModel?.coreModel;
        if (!core) {
          console.error("Live2D coreModel missing");
          return;
        }

        coreRef.current = core;

        const fitModel = () => {
          if (!containerRef.current || !appRef.current || !modelRef.current) return;

          const width = containerRef.current.clientWidth;
          const height = containerRef.current.clientHeight;

          appRef.current.renderer.resize(width, height);

          const currentModel = modelRef.current;
          currentModel.anchor.set(0.5, 0.5);

          const isMobile = width < 640;
          const isTablet = width >= 640 && width < 1024;

          let scale = 0.16;
          if (isMobile) scale = 0.11;
          else if (isTablet) scale = 0.135;

          currentModel.scale.set(scale);
          currentModel.x = width / 2;
          currentModel.y = isMobile ? height * 0.58 : height * 0.6;
        };

        fitModel();
        // Use ResizeObserver instead of window.resize to handle zoom correctly
        const ro = new ResizeObserver(() => fitModel());
        ro.observe(containerRef.current);
        resizeHandler = () => ro.disconnect();

        startIdleBehavior(core);
        startBlinking(core);
        applyEmotion(core, model, "idle");
        setSafe(core, "ParamMouthOpenY", 0, 1);

        app.ticker.add(() => {
          if (model?.update) {
            model.update(app.ticker.deltaMS);
          }
        });
      } catch (error) {
        console.error("Failed to initialize AnimeCharacter:", error);
      }
    }

    init();

    return () => {
      destroyed = true;

      if (resizeHandler) {
        resizeHandler(); // disconnects the ResizeObserver
      }

      if (blinkIntervalRef.current) {
        clearInterval(blinkIntervalRef.current);
        blinkIntervalRef.current = null;
      }

      if (blinkTimeoutRef.current) {
        clearTimeout(blinkTimeoutRef.current);
        blinkTimeoutRef.current = null;
      }

      stopIdleBehavior();
      destroyApp();

      appRef.current = null;
      modelRef.current = null;
      coreRef.current = null;
    };
  }, []);

  useEffect(() => {
    const core = coreRef.current;
    const model = modelRef.current;
    if (!core || !model) return;

    applyEmotion(core, model, emotion);
  }, [emotion]);

  useEffect(() => {
    const core = coreRef.current;
    if (!core) return;

    const baseBrowByEmotion: Record<Emotion, number> = {
      idle: 0,
      happy: 0.32,
      shy: -0.56,
      caring: 0.1,
      excited: -0.3,
      thinking: 0,
      sad: -0.56,
    };

    if (!speaking) {
      setSafe(core, "ParamMouthOpenY", 0, 1);
      setSafe(core, "ParamAngleZ", 0, 0.25);
      setSafe(core, "ParamBrowLY", baseBrowByEmotion[emotion] ?? 0, 0.25);
      setSafe(core, "ParamBrowRY", baseBrowByEmotion[emotion] ?? 0, 0.25);
      return;
    }

    const clamped = Math.max(0, Math.min(audioLevel || 0, 1));
    const mouthValue = 0.05 + clamped * 1.1;
    const nowSec = performance.now() * 0.001;
    const nodOffset = -clamped * 2.2 + Math.sin(nowSec * 5.2) * clamped * 1.1;
    const tiltOffset = Math.sin(nowSec * 3.8) * (0.6 + clamped * 2.1);
    const browLift = (baseBrowByEmotion[emotion] ?? 0) + clamped * 0.28;

    setSafe(core, "ParamMouthOpenY", Math.min(mouthValue, 1.2), 1);
    setSafe(core, "ParamAngleY", nodOffset, 0.22);
    setSafe(core, "ParamAngleZ", tiltOffset, 0.22);
    setSafe(core, "ParamBrowLY", browLift, 0.25);
    setSafe(core, "ParamBrowRY", browLift, 0.25);
  }, [audioLevel, speaking, emotion]);

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-hidden rounded-[28px]"
    />
  );
}
