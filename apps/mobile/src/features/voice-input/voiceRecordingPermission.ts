import { requestRecordingPermissionsAsync } from "expo-audio";
import { AppState, Platform } from "react-native";

export function createVoiceRecordingPermission(onBackground: () => void) {
  let requesting = false;
  let disposed = false;
  let resume: (() => void) | null = null;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") resume?.();
    if (state === "background" && !requesting) onBackground();
  });
  return {
    requestPermission: async (request = requestRecordingPermissionsAsync) => {
      // Android backgrounds for permission UI. iOS can still be inactive when it answers.
      requesting = Platform.OS === "android";
      try {
        const permission = await request();
        if (!disposed && AppState.currentState !== "active") {
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
        }
        return permission;
      } finally {
        requesting = false;
        resume = null;
      }
    },
    dispose: () => {
      disposed = true;
      subscription.remove();
      resume?.();
    },
  };
}
