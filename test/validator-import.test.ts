import { beforeEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "../src/logging.js";

vi.mock("../src/logging.js", () => ({ getLogger: vi.fn() }));

describe("Validator import", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.mocked(getLogger).mockReset();
  });

  it("starts its logger only when validation is requested", async () => {
    const { getValidator } = await import("../src/validator.js");
    const validator = getValidator();
    expect(getValidator()).toBe(validator);
    expect(getLogger).not.toHaveBeenCalled();

    const debug = vi.fn();
    vi.mocked(getLogger).mockReturnValue({ debug } as ReturnType<typeof getLogger>);
    expect(validator.validate({ type: "string" }, "hello").valid).toBe(true);
    expect(getLogger).toHaveBeenCalledOnce();
    expect(debug).toHaveBeenCalled();
  });

  it("uses an injected logger for valid and invalid arguments without starting the default logger", async () => {
    const { Validator } = await import("../src/validator.js");
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const validator = new Validator(logger);
    expect(validator.validate({ type: "string" }, "hello").valid).toBe(true);
    expect(validator.validate({ type: "string" }, 42).valid).toBe(false);
    expect(logger.debug).toHaveBeenCalledWith("Validation passed", expect.any(Object));
    expect(logger.warn).toHaveBeenCalledWith("Validation failed", expect.objectContaining({
      errors: expect.arrayContaining([expect.objectContaining({ keyword: "type" })]),
    }));
    expect(getLogger).not.toHaveBeenCalled();
  });
});
