import { describe, expect, it } from "vitest";
import { isExcludedReservationRoomType } from "./reservationFilters";

describe("isExcludedReservationRoomType", () => {
  it.each(["PM", "PR", "pm", " pr "])("excludes room type %s", (roomTypeCode) => {
    expect(isExcludedReservationRoomType(roomTypeCode)).toBe(true);
  });

  it.each(["DLX", "PMS", "", null, undefined])(
    "keeps room type %s",
    (roomTypeCode) => {
      expect(isExcludedReservationRoomType(roomTypeCode)).toBe(false);
    }
  );
});
