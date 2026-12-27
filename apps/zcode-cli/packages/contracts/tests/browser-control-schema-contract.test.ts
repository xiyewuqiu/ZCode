import { describe, expect, expectTypeOf, it } from "vitest";
import * as contracts from "../src/index.js";
import * as interfaceContracts from "../src/interfaces/index.js";
import type {
  BrowserBackendDescriptor as SharedBrowserBackendDescriptor,
  BrowserCommand as SharedBrowserCommand,
  BrowserCommandResult as SharedBrowserCommandResult,
  BrowserDialog as SharedBrowserDialog,
  BrowserRecordingOptions as SharedBrowserRecordingOptions,
  BrowserSnapshot as SharedBrowserSnapshot,
} from "@zcode/shared";
import {
  BROWSER_VIEWPORT_ZOOM_OPTIONS as sharedBrowserViewportZoomOptions,
  browserBackendDescriptorSchema as sharedBrowserBackendDescriptorSchema,
  browserCommandResultSchema as sharedBrowserCommandResultSchema,
  browserCommandSchema as sharedBrowserCommandSchema,
  browserRecordingOptionsSchema as sharedBrowserRecordingOptionsSchema,
  browserSnapshotSchema as sharedBrowserSnapshotSchema,
  browserUseDefaultBrowserSchema as sharedBrowserUseDefaultBrowserSchema,
} from "@zcode/shared";
import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
  BrowserDialog,
  BrowserRecordingOptions,
  BrowserSnapshot,
} from "../src/interfaces/browser-control.port.js";

describe("Browser contracts stay aligned with shared", () => {
  it("does not maintain a parallel Browser type surface", () => {
    expectTypeOf<BrowserBackendDescriptor>().toEqualTypeOf<SharedBrowserBackendDescriptor>();
    expectTypeOf<BrowserCommand>().toEqualTypeOf<SharedBrowserCommand>();
    expectTypeOf<BrowserCommandResult>().toEqualTypeOf<SharedBrowserCommandResult>();
    expectTypeOf<BrowserDialog>().toEqualTypeOf<SharedBrowserDialog>();
    expectTypeOf<BrowserRecordingOptions>().toEqualTypeOf<SharedBrowserRecordingOptions>();
    expectTypeOf<BrowserSnapshot>().toEqualTypeOf<SharedBrowserSnapshot>();
  });

  it("re-exports the shared runtime schemas through every public Browser barrel", () => {
    expect(contracts.browserBackendDescriptorSchema).toBe(sharedBrowserBackendDescriptorSchema);
    expect(contracts.browserCommandSchema).toBe(sharedBrowserCommandSchema);
    expect(contracts.browserCommandResultSchema).toBe(sharedBrowserCommandResultSchema);
    expect(contracts.browserRecordingOptionsSchema).toBe(sharedBrowserRecordingOptionsSchema);
    expect(contracts.browserSnapshotSchema).toBe(sharedBrowserSnapshotSchema);
    expect(contracts.browserUseDefaultBrowserSchema).toBe(sharedBrowserUseDefaultBrowserSchema);
    expect(contracts.BROWSER_VIEWPORT_ZOOM_OPTIONS).toBe(sharedBrowserViewportZoomOptions);

    expect(interfaceContracts.browserBackendDescriptorSchema).toBe(
      sharedBrowserBackendDescriptorSchema,
    );
    expect(interfaceContracts.browserCommandSchema).toBe(sharedBrowserCommandSchema);
    expect(interfaceContracts.browserCommandResultSchema).toBe(sharedBrowserCommandResultSchema);
    expect(interfaceContracts.browserRecordingOptionsSchema).toBe(sharedBrowserRecordingOptionsSchema);
    expect(interfaceContracts.browserSnapshotSchema).toBe(sharedBrowserSnapshotSchema);
    expect(interfaceContracts.browserUseDefaultBrowserSchema).toBe(sharedBrowserUseDefaultBrowserSchema);
    expect(interfaceContracts.BROWSER_VIEWPORT_ZOOM_OPTIONS).toBe(sharedBrowserViewportZoomOptions);
  });
});
