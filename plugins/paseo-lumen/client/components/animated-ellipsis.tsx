import React, { memo } from "react";
import { Platform, Text, type TextStyle } from "react-native";

const isWeb = Platform.OS === "web";

interface AnimatedEllipsisProps {
  style?: TextStyle;
  active?: boolean;
}

/** Pure CSS wave-hopping ellipsis on web; zero JS timers or animation loops. */
export const AnimatedEllipsis = memo(function AnimatedEllipsis({
  style,
  active = true,
}: AnimatedEllipsisProps) {
  if (!isWeb) {
    return <Text style={style}>...</Text>;
  }
  const inlineStyle: React.CSSProperties = {
    color: typeof style?.color === "string" ? style.color : undefined,
    fontSize: typeof style?.fontSize === "number" ? style.fontSize : undefined,
    fontWeight: style?.fontWeight as React.CSSProperties["fontWeight"],
    fontFamily: typeof style?.fontFamily === "string" ? style.fontFamily : undefined,
  };
  if (!active) {
    return (
      <span aria-hidden="true" style={{ ...inlineStyle, marginLeft: 4 }}>
        ...
      </span>
    );
  }
  return (
    <span
      className="lumen-ellipsis"
      data-lumen-animating="true"
      aria-hidden="true"
      style={inlineStyle}
    >
      <span>.</span>
      <span>.</span>
      <span>.</span>
    </span>
  );
});
