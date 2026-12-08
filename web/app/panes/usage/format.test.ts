import { describe, expect, it } from "vitest";
import {
  formatDuration,
  formatPercent,
  formatRate,
  formatTokens,
  formatUsd,
} from "./format.ts";

describe("formatTokens", () => {
  it("keeps small counts whole", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(7)).toBe("7");
    expect(formatTokens(999)).toBe("999");
  });

  it("switches to k at a thousand", () => {
    expect(formatTokens(1_000)).toBe("1k");
    expect(formatTokens(1_500)).toBe("1.5k");
    expect(formatTokens(268_400)).toBe("268.4k");
  });

  it("switches to M at a million", () => {
    expect(formatTokens(1_500_000)).toBe("1.5M");
    expect(formatTokens(9_240_000)).toBe("9.24M");
    expect(formatTokens(21_600_000)).toBe("21.6M");
  });

  it("rounds up into the next unit instead of printing 1000k", () => {
    expect(formatTokens(999_999)).toBe("1M");
  });

  it("shows a dash for a missing value", () => {
    expect(formatTokens(null)).toBe("-");
    expect(formatTokens(Number.NaN)).toBe("-");
  });
});

describe("formatUsd", () => {
  it("drops cents from nothing", () => {
    expect(formatUsd(0)).toBe("$0");
  });

  it("keeps more decimals under a dollar", () => {
    expect(formatUsd(0.0412)).toBe("$0.041");
    expect(formatUsd(0.0091)).toBe("$0.0091");
  });

  it("uses cents above a dollar", () => {
    expect(formatUsd(3.47)).toBe("$3.47");
    expect(formatUsd(168.42)).toBe("$168.42");
  });

  it("groups thousands", () => {
    expect(formatUsd(1_234.5)).toBe("$1,234.50");
  });

  it("shows a dash for a missing value", () => {
    expect(formatUsd(null)).toBe("-");
  });
});

describe("formatRate", () => {
  it("prints one decimal without a unit", () => {
    expect(formatRate(52.4)).toBe("52.4");
    expect(formatRate(0)).toBe("0.0");
    expect(formatRate(118.44)).toBe("118.4");
  });

  it("shows a dash for a null speed", () => {
    expect(formatRate(null)).toBe("-");
  });
});

describe("formatDuration", () => {
  it("uses seconds under a minute", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(45_000)).toBe("45s");
  });

  it("uses minutes under an hour", () => {
    expect(formatDuration(120_000)).toBe("2m");
  });

  it("pairs hours and minutes", () => {
    expect(formatDuration(8_040_000)).toBe("2h 14m");
    expect(formatDuration(7_200_000)).toBe("2h");
  });

  it("pairs days and hours", () => {
    expect(formatDuration(345_600_000)).toBe("4d");
    expect(formatDuration(331_200_000)).toBe("3d 20h");
  });

  it("never goes negative and shows a dash when missing", () => {
    expect(formatDuration(-5_000)).toBe("0s");
    expect(formatDuration(null)).toBe("-");
  });
});

describe("formatPercent", () => {
  it("rounds utilization to whole percent", () => {
    expect(formatPercent(0.42)).toBe("42%");
    expect(formatPercent(0.999)).toBe("100%");
    expect(formatPercent(null)).toBe("-");
  });
});
