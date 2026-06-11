import { io } from "socket.io-client";

export const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

export function connectSocket(token: string) {
  return io(API_URL, {
    auth: { token },
    transports: ["websocket", "polling"],
  });
}
