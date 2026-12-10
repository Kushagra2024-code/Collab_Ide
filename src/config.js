const rawApiUrl = (import.meta.env.VITE_API_URL || "").replace(/\/+$/, "");
export const API_URL = rawApiUrl;
export const SOCKET_URL = rawApiUrl || "http://localhost:5000";
