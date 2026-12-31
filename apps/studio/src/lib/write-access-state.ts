import type { StudioCsrfResponse } from "./cdp-types.ts";

export type StudioWriteAccess =
  | {
      readonly status: "loading";
      readonly canWrite: false;
      readonly csrfToken: null;
      readonly role: null;
      readonly loading: true;
      readonly error: null;
    }
  | {
      readonly status: "error";
      readonly canWrite: false;
      readonly csrfToken: null;
      readonly role: null;
      readonly loading: false;
      readonly error: string;
    }
  | {
      readonly status: "read_only";
      readonly canWrite: false;
      readonly csrfToken: null;
      readonly role: StudioCsrfResponse["role"] | null;
      readonly loading: false;
      readonly error: null;
    }
  | {
      readonly status: "writable";
      readonly canWrite: true;
      readonly csrfToken: string;
      readonly role: StudioCsrfResponse["role"];
      readonly loading: false;
      readonly error: null;
    };

export const LOADING_WRITE_ACCESS: StudioWriteAccess = {
  status: "loading",
  canWrite: false,
  csrfToken: null,
  role: null,
  loading: true,
  error: null,
};

export const SIGNED_OUT_WRITE_ACCESS: StudioWriteAccess = {
  status: "read_only",
  canWrite: false,
  csrfToken: null,
  role: null,
  loading: false,
  error: null,
};

export function writeAccessFromCsrf(res: StudioCsrfResponse): StudioWriteAccess {
  if (res.canWrite && res.csrfToken) {
    return {
      status: "writable",
      canWrite: true,
      csrfToken: res.csrfToken,
      role: res.role,
      loading: false,
      error: null,
    };
  }
  return {
    status: "read_only",
    canWrite: false,
    csrfToken: null,
    role: res.role,
    loading: false,
    error: null,
  };
}

export function writeAccessFromError(message: string): StudioWriteAccess {
  return {
    status: "error",
    canWrite: false,
    csrfToken: null,
    role: null,
    loading: false,
    error: message,
  };
}
