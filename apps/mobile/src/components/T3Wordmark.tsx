import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="AgentCouncil"
      height={props.height}
      width={props.height}
      viewBox="0 0 64 64"
    >
      <ThemedPath
        d="M32 5A8 8 0 1 1 32 21A8 8 0 1 1 32 5ZM14.5 37.5A8 8 0 1 1 14.5 53.5A8 8 0 1 1 14.5 37.5ZM49.5 37.5A8 8 0 1 1 49.5 53.5A8 8 0 1 1 49.5 37.5ZM32 30A4.5 4.5 0 1 1 32 39A4.5 4.5 0 1 1 32 30ZM26.5 19.5L19.5 38.5L23.5 40L30.5 21Z M37.5 19.5L33.5 21L40.5 40L44.5 38.5Z M22.5 43.5H41.5V47.5H22.5Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
