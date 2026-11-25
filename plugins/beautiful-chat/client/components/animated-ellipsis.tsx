import React, { useEffect, useRef } from "react";
import { Animated, Easing, Platform, View, type TextStyle } from "react-native";

interface AnimatedEllipsisProps {
  style?: TextStyle;
  active?: boolean;
}

const DOT_COUNT = 3;
const STEP_DELAY_MS = 180;
const RISE_MS = 280;
const FALL_MS = 280;
const REST_MS = 620;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Three staggered dots that gently hop and brighten in sequence while an
 * action is in progress. Falls back to static dots when reduced motion is on.
 */
export function AnimatedEllipsis({ style, active = true }: AnimatedEllipsisProps) {
  const progress = useRef(Array.from({ length: DOT_COUNT }, () => new Animated.Value(0))).current;

  useEffect(() => {
    if (!active || prefersReducedMotion()) {
      progress.forEach((value) => value.setValue(1));
      return;
    }

    const useNativeDriver = Platform.OS !== "web";
    const loops = progress.map((value, index) => {
      value.setValue(0);
      const leadDelay = index * STEP_DELAY_MS;
      const tailDelay = (DOT_COUNT - 1 - index) * STEP_DELAY_MS + REST_MS;
      return Animated.loop(
        Animated.sequence([
          ...(leadDelay > 0 ? [Animated.delay(leadDelay)] : []),
          Animated.timing(value, {
            toValue: 1,
            duration: RISE_MS,
            easing: Easing.out(Easing.ease),
            useNativeDriver,
          }),
          Animated.timing(value, {
            toValue: 0,
            duration: FALL_MS,
            easing: Easing.in(Easing.ease),
            useNativeDriver,
          }),
          Animated.delay(tailDelay),
        ]),
      );
    });

    loops.forEach((loop) => loop.start());
    return () => {
      loops.forEach((loop) => loop.stop());
    };
  }, [active, progress]);

  return (
    <View
      accessible={false}
      style={{
        flexDirection: "row",
        alignItems: "baseline",
        marginLeft: 4,
        gap: 1,
      }}
    >
      {progress.map((value, index) => (
        <Animated.Text
          key={index}
          style={[
            style,
            {
              opacity: value.interpolate({
                inputRange: [0, 1],
                outputRange: [0.22, 1],
              }),
              transform: [
                {
                  translateY: value.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0, -2],
                  }),
                },
              ],
            },
          ]}
        >
          .
        </Animated.Text>
      ))}
    </View>
  );
}
