const EXCLUDED_ROOM_TYPES = new Set(["PM", "PR"]);

export function isExcludedReservationRoomType(roomTypeCode) {
  return EXCLUDED_ROOM_TYPES.has(String(roomTypeCode || "").trim().toUpperCase());
}
