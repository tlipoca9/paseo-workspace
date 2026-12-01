import { useEffect, useState, type RefObject } from "react";
import { Platform } from "react-native";
import { getSharedLumenAnimationGate } from "../animation-gate";

const isWeb = Platform.OS === "web";

function resolveDomElement(node: unknown): Element | null {
  if (typeof Element !== "undefined" && node instanceof Element) {
    return node;
  }
  return null;
}

/**
 * Subscribes a running Lumen card to the single shared IntersectionObserver and host
 * dormancy/ambient-motion gate. Completed cards stay completely unsubscribed.
 */
export function useLumenAnimationActive(
  ref: RefObject<unknown>,
  isRunning: boolean,
): boolean {
  const [animating, setAnimating] = useState(false);

  useEffect(() => {
    if (!isWeb || !isRunning) {
      setAnimating(false);
      return;
    }
    const element = resolveDomElement(ref.current);
    if (!element) {
      setAnimating(false);
      return;
    }
    const gate = getSharedLumenAnimationGate();
    setAnimating(gate.isTargetAnimating(element));
    return gate.subscribeRunningTarget(element, setAnimating);
  }, [ref, isRunning]);

  return isRunning && animating;
}
