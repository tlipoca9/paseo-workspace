import React, { useEffect, useRef } from "react";
import { Animated, Easing, Image, Platform, View } from "react-native";
import type { ExtendedThemeTokens } from "./theme-tokens";
import {
  GEMINI_BLINK_CLOSED_URI,
  GEMINI_BLINK_HALF_URI,
  GEMINI_BLINK_OPEN_URI,
  GEMINI_IDLE_STAR_URI,
} from "../tool-groups/mascot-assets";

interface MascotAvatarProps {
  active: boolean;
  tokens: ExtendedThemeTokens;
  size?: number;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Head-locked 3-frame Gemini-chan chibi avatar using smooth 60fps ping-pong
 * crossfades (Frame 1 -> Frame 2 -> Frame 3 -> Frame 2 -> Frame 1) synced with
 * elastic anticipation & playful head-tilt motion while active, swapping to a
 * quiet 22x22 star emblem once completed.
 */
export function MascotAvatar({ active, size = 44 }: MascotAvatarProps) {
  const phase = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!active || prefersReducedMotion()) {
      phase.setValue(0);
      return;
    }

    const useNativeDriver = Platform.OS !== "web";
    phase.setValue(0);
    const loop = Animated.loop(
      Animated.timing(phase, {
        toValue: 1,
        duration: 3400,
        easing: Easing.linear,
        useNativeDriver,
      }),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [active, phase]);

  if (!active) {
    return (
      <View
        accessible={false}
        style={{
          width: 22,
          height: 22,
          borderRadius: 6,
          backgroundColor: "rgba(174, 142, 255, 0.1)",
          borderWidth: 1,
          borderColor: "rgba(174, 142, 255, 0.24)",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <Image
          source={{ uri: GEMINI_IDLE_STAR_URI }}
          resizeMode="contain"
          style={{ width: 15, height: 15 }}
        />
      </View>
    );
  }

  const animatedTransform = [
    {
      translateY: phase.interpolate({
        inputRange: [0, 0.26, 0.38, 0.54, 0.66, 0.86, 1],
        outputRange: [0, 0.5, -1.8, -0.4, -1.1, -0.9, 0],
      }),
    },
    {
      rotate: phase.interpolate({
        inputRange: [0, 0.26, 0.38, 0.54, 0.66, 0.86, 1],
        outputRange: ["0deg", "0.4deg", "-1.5deg", "0.4deg", "1.8deg", "-0.6deg", "0deg"],
      }),
    },
    {
      scale: phase.interpolate({
        inputRange: [0, 0.26, 0.38, 0.54, 0.66, 0.86, 1],
        outputRange: [1, 0.995, 1.022, 1.006, 1.015, 1.01, 1],
      }),
    },
  ];

  const opacityF2 = phase.interpolate({
    inputRange: [0, 0.26, 0.33, 0.86, 0.94, 1],
    outputRange: [0, 0, 1, 1, 0, 0],
  });

  const opacityF3 = phase.interpolate({
    inputRange: [0, 0.52, 0.59, 0.79, 0.86, 1],
    outputRange: [0, 0, 1, 1, 0, 0],
  });

  return (
    <View
      accessible={false}
      style={{
        position: "relative",
        width: size,
        height: size,
        borderRadius: 10,
        overflow: "hidden",
        backgroundColor: "rgba(130, 118, 224, 0.28)",
        borderWidth: 1,
        borderColor: "rgba(155, 134, 255, 0.55)",
        ...(Platform.OS === "web"
          ? ({
              backgroundImage:
                "radial-gradient(circle at 30% 18%, rgba(66, 133, 244, 0.42) 0%, rgba(155, 114, 203, 0.3) 56%, rgba(217, 101, 112, 0.22) 100%)",
              boxShadow:
                "0 0 14px rgba(138, 120, 255, 0.32), inset 0 0 10px rgba(137, 180, 255, 0.22)",
            } as object)
          : null),
        flexShrink: 0,
      }}
    >
      <Animated.Image
        source={{ uri: GEMINI_BLINK_OPEN_URI }}
        resizeMode="contain"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: size,
          height: size,
          transform: animatedTransform,
        }}
      />
      <Animated.Image
        source={{ uri: GEMINI_BLINK_HALF_URI }}
        resizeMode="contain"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: size,
          height: size,
          opacity: opacityF2,
          transform: animatedTransform,
        }}
      />
      <Animated.Image
        source={{ uri: GEMINI_BLINK_CLOSED_URI }}
        resizeMode="contain"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: size,
          height: size,
          opacity: opacityF3,
          transform: animatedTransform,
        }}
      />
    </View>
  );
}
