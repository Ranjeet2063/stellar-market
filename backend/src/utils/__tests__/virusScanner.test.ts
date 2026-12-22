import fs from "fs";

const mockGetVersion = jest.fn();
const mockIsInfected = jest.fn();
const mockInit = jest.fn();

jest.mock("clamscan", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    init: mockInit,
  })),
}));

const mockAuditLog = jest.fn();
jest.mock("../auditLogger", () => ({
  auditLogger: {
    log: (...args: unknown[]) => mockAuditLog(...args),
  },
}));

jest.mock("../../lib/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { initializeVirusScanner, scanFile } from "../virusScanner";

describe("virusScanner.scanFile", () => {
  const existsSpy = jest.spyOn(fs, "existsSync");

  beforeAll(async () => {
    mockGetVersion.mockResolvedValue("ClamAV 1.0.0");
    mockInit.mockResolvedValue({
      getVersion: mockGetVersion,
      isInfected: mockIsInfected,
    });
    await initializeVirusScanner();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    existsSpy.mockReturnValue(true);
  });

  afterAll(() => {
    existsSpy.mockRestore();
  });

  it("reports isInfected: true with detected virus names when ClamAV returns viruses", async () => {
    mockIsInfected.mockResolvedValueOnce({
      isInfected: true,
      viruses: ["Eicar-Test-Signature"],
    });

    const result = await scanFile("/tmp/eicar.txt");

    expect(result).toEqual({
      isInfected: true,
      viruses: ["Eicar-Test-Signature"],
    });
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "VIRUS_DETECTED",
        details: {
          filePath: "/tmp/eicar.txt",
          viruses: ["Eicar-Test-Signature"],
        },
      }),
    );
  });

  it("reports isInfected: true even when ClamAV returns an empty viruses array", async () => {
    mockIsInfected.mockResolvedValueOnce({
      isInfected: true,
      viruses: [],
    });

    const result = await scanFile("/tmp/suspicious-empty.bin");

    expect(result).toEqual({
      isInfected: true,
      viruses: [],
    });
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "VIRUS_DETECTED",
        details: {
          filePath: "/tmp/suspicious-empty.bin",
          viruses: [],
        },
      }),
    );
  });

  it("reports isInfected: true even when ClamAV returns undefined or null viruses", async () => {
    mockIsInfected.mockResolvedValueOnce({
      isInfected: true,
      viruses: undefined,
    });

    const undefinedResult = await scanFile("/tmp/suspicious-undef.bin");
    expect(undefinedResult).toEqual({
      isInfected: true,
      viruses: [],
    });

    mockIsInfected.mockResolvedValueOnce({
      isInfected: true,
      viruses: null,
    });

    const nullResult = await scanFile("/tmp/suspicious-null.bin");
    expect(nullResult).toEqual({
      isInfected: true,
      viruses: [],
    });
    expect(mockAuditLog).toHaveBeenCalledTimes(2);
  });

  it("reports isInfected: false when ClamAV finds no infection", async () => {
    mockIsInfected.mockResolvedValueOnce({
      isInfected: false,
      viruses: [],
    });

    const result = await scanFile("/tmp/clean.pdf");

    expect(result).toEqual({ isInfected: false });
    expect(mockAuditLog).not.toHaveBeenCalled();
  });
});
