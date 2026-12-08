import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ArtifactItem, artifactUrl, isImageArtifact } from "./detail.tsx";

afterEach(() => {
  cleanup();
});

const IMAGE = "/Users/purabola/shots/dashboard-1440.png";

describe("artifact paths", () => {
  it("treats the five image extensions as images, in any case", () => {
    for (const path of ["a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "A.PNG"]) {
      expect(isImageArtifact(path)).toBe(true);
    }
    expect(isImageArtifact("report.md")).toBe(false);
    expect(isImageArtifact("notes")).toBe(false);
  });

  it("url-encodes the absolute path for GET /api/artifact", () => {
    expect(artifactUrl(IMAGE)).toBe(
      "/api/artifact?path=%2FUsers%2Fpurabola%2Fshots%2Fdashboard-1440.png",
    );
  });
});

describe("ArtifactItem", () => {
  it("keeps a non-image artifact as a plain path", () => {
    render(
      <ul>
        <ArtifactItem path="/tmp/foreman-1/report.md" />
      </ul>,
    );
    expect(screen.getByText("/tmp/foreman-1/report.md")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("shows a thumbnail that opens the full image in a new tab", () => {
    render(
      <ul>
        <ArtifactItem path={IMAGE} />
      </ul>,
    );
    const image = screen.getByRole("img") as HTMLImageElement;
    expect(image.src).toContain("/api/artifact?path=");
    expect(image.alt).toBe(IMAGE);

    const link = screen.getByTitle(`Open ${IMAGE} in a new tab`);
    expect(link.getAttribute("href")).toBe(artifactUrl(IMAGE));
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("falls back to the path with a not available note when the image fails", () => {
    render(
      <ul>
        <ArtifactItem path={IMAGE} />
      </ul>,
    );
    fireEvent.error(screen.getByRole("img"));

    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText(IMAGE)).toBeTruthy();
    expect(screen.getByText("not available")).toBeTruthy();
  });
});
