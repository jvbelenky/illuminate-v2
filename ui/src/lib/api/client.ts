import { DEFAULT_UNITS, type LengthUnit } from '$lib/utils/unitConversion';
import type {
  LampSelectionOptions,
  SurfaceReflectances,
  StateHashes
} from '$lib/types/project';
import type {
  Ashrae241Inputs,
  Ashrae241Result,
  Ashrae241SpaceTypes,
  GuvStandard,
  ReportRequest,
  ExportRequest,
  AddZoneResponse as GeneratedAddZoneResponse,
  SessionZoneUpdateResponse as GeneratedSessionZoneUpdateResponse,
  ContentHashResponse,
  IesAnalysisResponse,
  IesPlotResponse,
  PhotometricAxisToken,
  HousingFaceToken,
  HousingRoll,
  EmitterOffset,
  LampFilesResponse,
  CopyEntityRequest,
  RoomGeometry,
  RoomUpdateResponse,
  SessionObjectInput,
  SessionObjectUpdate,
  SessionObjectState,
  SetUnitsObjectCoords,
  AddObjectResponse as GeneratedAddObjectResponse,
  SessionObjectUpdateResponse as GeneratedSessionObjectUpdateResponse,
  ZoneLimit,
} from '$lib/api/contract';
import {
  validateResponse,
  SessionInitResponseSchema,
  SessionZoneUpdateResponseSchema,
  CalculateResponseSchema,
  CheckLampsResponseSchema,
  LoadSessionResponseSchema,
  PositionWarningsResponseSchema,
  NudgeIntoBoundsResponseSchema,
  AddObjectResponseSchema,
  SessionObjectUpdateResponseSchema,
  GetObjectsResponseSchema,
  type LoadSessionResponse,
  type PositionWarningsResponse,
  type NudgeIntoBoundsResponse,
} from './schemas';
import {
  sessionState,
  generateSessionId,
  getSessionId,
  setSessionId,
  hasSessionId,
  setSessionExpiredHandler,
  getToken,
  setSession,
  hasSession,
  clearSession,
} from '$lib/stores/sessionState';

// Re-export session state functions for backward compatibility
export { generateSessionId, getSessionId, setSessionId, hasSessionId, setSessionExpiredHandler };
// Export new secure session functions
export { getToken, setSession, hasSession, clearSession };

// Re-export types from schemas for backward compatibility
export type { LoadSessionResponse };

/**
 * Response after adding a zone to the session — sourced from the generated
 * OpenAPI contract (`components['schemas']['AddZoneResponse']`), with one
 * override: `state_hashes` is typed as a generic `Record<string, unknown>`
 * in the generated schema because the backend Pydantic model declares it as
 * `Optional[Dict[str, Any]]` (api/api/v1/session_schemas.py). The frontend
 * has independently derived the concrete `StateHashes` shape, and callers
 * (e.g. `applyStateHashes()` in `stores/project.ts`) rely on it, so the
 * precise type is kept here rather than regressing to the generic one.
 */
export type AddZoneResponse = Omit<GeneratedAddZoneResponse, 'state_hashes'> & {
  state_hashes?: StateHashes | null;
};

/**
 * Response after updating a zone — sourced from the generated OpenAPI
 * contract, with two overrides relative to
 * `components['schemas']['SessionZoneUpdateResponse']`:
 * - `state_hashes`: same generic-vs-concrete gap as `AddZoneResponse` above.
 * - `message`: the generated schema marks this required, matching the
 *   backend model's `message: str = "Zone updated"` default (always
 *   serialized). The existing runtime Zod schema (`schemas.ts`) intentionally
 *   treats it as optional for defensive parsing, and no consumer reads this
 *   field, so it is kept optional here too rather than forcing unrelated call
 *   sites (e.g. the local no-op response in `zoneSyncService.ts`) to
 *   fabricate a message string.
 */
export type SessionZoneUpdateResponse = Omit<
  GeneratedSessionZoneUpdateResponse,
  'state_hashes' | 'message'
> & {
  state_hashes?: StateHashes | null;
  message?: string;
};

export type { SessionObjectInput, SessionObjectUpdate, SessionObjectState, SetUnitsObjectCoords };

/**
 * Response after adding or copying an object — the generated contract with
 * `state_hashes` narrowed to the frontend's `StateHashes` (same reasoning as
 * `AddZoneResponse` above).
 */
export type AddObjectResponse = Omit<GeneratedAddObjectResponse, 'state_hashes'> & {
  state_hashes?: StateHashes | null;
};

/**
 * Response after updating an object — the generated contract with
 * `state_hashes` narrowed and `message` optional (same reasoning as
 * `SessionZoneUpdateResponse` above).
 */
export type SessionObjectUpdateResponse = Omit<
  GeneratedSessionObjectUpdateResponse,
  'state_hashes' | 'message'
> & {
  state_hashes?: StateHashes | null;
  message?: string;
};

// API base URL - configurable via environment variable
const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Human-readable message for an error: FastAPI's `{"detail": "..."}` body
 * becomes its detail string; anything else falls back to the message.
 */
export function errorDetail(e: unknown, fallback = 'Request failed'): string {
  // AbortSignal.timeout rejects with a TimeoutError whose message is the opaque "signal timed out"
  if (e instanceof DOMException && e.name === 'TimeoutError') return `${fallback}: the server did not answer in time`;
  const message = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  if (!message) return fallback;
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed === 'object' && typeof parsed.detail === 'string') return parsed.detail;
  } catch {
    // not JSON — use the message as-is
  }
  // An HTML body did not come from the API: a reverse proxy answered before the
  // request reached it (nginx's own 413/502/504 pages). Never print the markup.
  if (/^\s*<(!doctype|html)/i.test(message)) {
    const status = e instanceof ApiError ? e.status : undefined;
    if (status === 413) return 'The request was too large for the server to accept (HTTP 413)';
    return status == null ? fallback : `${fallback} (HTTP ${status})`;
  }
  return message;
}

// ============================================================
// Budget Exceeded Error Detection
// ============================================================

/**
 * Per-zone breakdown in budget error.
 */
export interface BudgetZoneBreakdown {
  id: string;
  name: string;
  type: 'plane' | 'volume';
  grid_points: number;
  memory_mb: number;
  percent: number;
}

/**
 * Reflectance breakdown (only present when reflectance is enabled).
 */
export interface BudgetReflectanceBreakdown {
  enabled: boolean;
  passes: number;
  grid_points: number;
  memory_mb: number;
  percent: number;
}

/**
 * Structured error returned when session exceeds compute budget.
 * Contains detailed breakdown of memory usage and suggestions.
 * Budget values are in MB of estimated peak memory.
 */
export interface BudgetError {
  error: 'budget_exceeded';
  message: string;
  budget: {
    used: number;   // peak memory MB
    max: number;    // limit MB
    percent: number;
  };
  breakdown: {
    zones: BudgetZoneBreakdown[];
    lamps: {
      count: number;
      memory_mb: number;
      percent: number;
    };
    // Only present when reflectance is enabled
    reflectance?: BudgetReflectanceBreakdown;
  };
  // Only present when estimated time exceeds or approaches the limit
  time_estimate?: {
    estimated_seconds: number;
    max_seconds: number;
    percent: number;
  };
  suggestions: string[];
}

/**
 * Type guard to check if an error detail is a budget exceeded error.
 */
export function isBudgetError(detail: unknown): detail is BudgetError {
  return (
    typeof detail === 'object' &&
    detail !== null &&
    (detail as Record<string, unknown>).error === 'budget_exceeded'
  );
}

/**
 * Parse an ApiError to extract BudgetError if present.
 * Returns the BudgetError if the error is a budget exceeded error, null otherwise.
 */
export function parseBudgetError(error: unknown): BudgetError | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status !== 400) return null;

  try {
    const parsed = JSON.parse(error.message);
    // FastAPI wraps errors in a "detail" field
    const detail = parsed.detail || parsed;
    if (isBudgetError(detail)) {
      return detail;
    }
  } catch {
    // Not a JSON error or not a budget error
  }

  return null;
}

// ============================================================
// Session Expiration Detection & Recovery
// ============================================================

/**
 * Check if an error indicates session expiration or invalid session state.
 * The backend returns:
 * - 404 with "Session not found" when the session was removed entirely
 * - 400 with "No active session" when the session exists but has no Room
 * - 401 when the session is expired, token is invalid/missing, or needs re-auth
 */
export function isSessionExpiredError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;

  // Session completely removed from backend
  if (error.status === 404 && error.message.includes('Session not found')) {
    return true;
  }

  // Session exists but not initialized (no Room)
  if (error.status === 400 && error.message.includes('No active session')) {
    return true;
  }

  // Session invalid — expired, token mismatch, or requires re-authentication
  if (error.status === 401) {
    return true;
  }

  return false;
}

// ============================================================
// Unified Request Infrastructure
// ============================================================

type ResponseType = 'json' | 'blob' | 'text';

interface ExtendedRequestOptions extends RequestInit {
  responseType?: ResponseType;
}

/**
 * Handle session expiration recovery for a failed request.
 * Returns true if recovery succeeded and request should be retried.
 */
async function handleSessionRecovery(
  error: ApiError,
  endpoint: string,
  isRetry: boolean
): Promise<boolean> {
  const isSessionEndpoint = endpoint.startsWith('/session');
  const isInitEndpoint = endpoint === '/session/init';

  if (!isSessionEndpoint || isInitEndpoint || isRetry || !isSessionExpiredError(error)) {
    return false;
  }

  // If another request is already reinitializing, wait for it
  if (sessionState.isReinitializing() && sessionState.getReinitPromise()) {
    console.log('[session] Waiting for ongoing reinit...');
    try {
      await sessionState.getReinitPromise();
      console.log('[session] Reinit complete, retrying request...');
      return true;
    } catch {
      return false;
    }
  }

  // First request to detect expiration - try to claim the reinit slot atomically
  const onExpired = sessionState.getOnSessionExpired();
  if (onExpired) {
    // Atomically claim the reinit slot BEFORE calling onExpired to prevent
    // a second request from starting a parallel reinit in the gap between
    // calling onExpired() and registering the promise.
    if (!sessionState.markReinitializing()) {
      // Another request beat us to it - wait for their reinit
      console.log('[session] Another request is already reinitializing, waiting...');
      try {
        await sessionState.getReinitPromise();
        console.log('[session] Reinit complete, retrying request...');
        return true;
      } catch {
        return false;
      }
    }

    console.log('[session] Session expired, reinitializing...');
    const reinitPromise = onExpired();
    sessionState.startReinit(reinitPromise);

    // We own the reinit
    try {
      await reinitPromise;
      console.log('[session] Reinitialized, retrying request...');
      return true;
    } catch (reinitError) {
      console.error('[session] Reinit failed:', reinitError);
      return false;
    } finally {
      sessionState.finishReinit();
    }
  }

  return false;
}

/**
 * Unified base request function that handles all response types.
 * Centralizes header building, session recovery, and response parsing.
 */
async function baseRequest<T>(
  endpoint: string,
  options: ExtendedRequestOptions = {},
  _isRetry: boolean = false
): Promise<T> {
  const { responseType = 'json', ...fetchOptions } = options;
  const url = `${API_BASE}${endpoint}`;
  const currentSessionId = sessionState.getSessionId();
  const currentToken = sessionState.getToken();

  // Build headers - only add Content-Type for JSON requests with body
  const headers: Record<string, string> = {
    ...(fetchOptions.headers as Record<string, string>),
  };

  // Add session ID and Authorization for session endpoints
  if (endpoint.startsWith('/session') && currentSessionId) {
    headers['X-Session-ID'] = currentSessionId;
    // Add Authorization header if we have a token
    if (currentToken) {
      headers['Authorization'] = `Bearer ${currentToken}`;
    }
  }

  // Add Content-Type for JSON requests with body
  if (responseType === 'json' && fetchOptions.body) {
    headers['Content-Type'] = 'application/json';
  }

  // Calculation and the PDF report are legitimately slow (the report renders
  // kinetics, plots and WeasyPrint for tens of seconds on a small server)
  const slow = endpoint.includes('/calculate') || endpoint.includes('/report/pdf');
  const timeout = slow ? 600_000 : 30_000;
  const response = await fetch(url, {
    ...fetchOptions,
    headers,
    signal: AbortSignal.timeout(timeout),
  });

  if (!response.ok) {
    const text = await response.text();
    const error = new ApiError(response.status, text || `Request failed: ${response.status}`);

    // Session expiration recovery with auto-retry
    if (!_isRetry && await handleSessionRecovery(error, endpoint, _isRetry)) {
      return baseRequest<T>(endpoint, options, true);
    }

    throw error;
  }

  // Parse response based on type
  switch (responseType) {
    case 'blob':
      return response.blob() as Promise<T>;
    case 'text':
      return response.text() as Promise<T>;
    default: {
      // JSON - handle empty responses
      const text = await response.text();
      return (text ? JSON.parse(text) : {}) as T;
    }
  }
}

/**
 * Make a JSON request. This is the primary request function for API calls.
 */
async function request<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  return baseRequest<T>(endpoint, { ...options, responseType: 'json' });
}

/**
 * Make a request that returns a Blob (for file downloads).
 */
async function requestBlob(
  endpoint: string,
  options: RequestInit = {}
): Promise<Blob> {
  return baseRequest<Blob>(endpoint, { ...options, responseType: 'blob' });
}

/**
 * Make a request that returns text (for non-JSON responses).
 */
async function requestText(
  endpoint: string,
  options: RequestInit = {}
): Promise<string> {
  return baseRequest<string>(endpoint, { ...options, responseType: 'text' });
}

// Health check
export async function checkHealth(): Promise<{ status: string }> {
  return request('/health');
}

// ============================================================
// Standard Zones
// ============================================================

// ============================================================
// Version Info
// ============================================================

export interface VersionInfo {
  app: string;
  version: string;
  guv_calcs_version: string;
}

export async function getVersion(): Promise<VersionInfo> {
  return request('/version');
}

// ============================================================
// Lamp Types & Presets
// ============================================================

// Module-level cached promise for lamp options (static data, fetched once)
let _lampOptionsPromise: Promise<LampSelectionOptions> | null = null;

export function getLampOptionsCached(): Promise<LampSelectionOptions> {
  if (!_lampOptionsPromise) {
    _lampOptionsPromise = request<LampSelectionOptions>('/lamps/options');
  }
  return _lampOptionsPromise;
}

export async function getLampOptions(): Promise<LampSelectionOptions> {
  return getLampOptionsCached();
}

// ============================================================
// Lamp Info (for popup display)
// ============================================================

export interface TlvLimits {
  skin: number;
  eye: number;
}

export interface LampInfoResponse {
  preset_id: string;
  name: string;
  total_power_mw: number;
  tlv_acgih: TlvLimits;
  tlv_icnirp: TlvLimits;
  photometric_plot_base64: string;
  spectrum_plot_base64: string | null;
  spectrum_linear_plot_base64?: string | null;
  spectrum_log_plot_base64?: string | null;
  has_spectrum: boolean;
  report_url: string | null;
  photometric_plot_hires_base64?: string | null;
  spectrum_plot_hires_base64?: string | null;
  spectrum_linear_plot_hires_base64?: string | null;
  spectrum_log_plot_hires_base64?: string | null;
}

export async function getLampInfo(
  presetId: string,
  spectrumScale: 'linear' | 'log' = 'log',
  theme: 'light' | 'dark' = 'dark',
  dpi: number = 150,
  includeHires: boolean = true
): Promise<LampInfoResponse> {
  return request(`/lamps/info/${encodeURIComponent(presetId)}?spectrum_scale=${spectrumScale}&theme=${theme}&dpi=${dpi}&include_hires=${includeHires}`);
}

export function getLampIesDownloadUrl(presetId: string): string {
  return `${API_BASE}/lamps/download/ies/${encodeURIComponent(presetId)}`;
}

export function getLampSpectrumDownloadUrl(presetId: string): string {
  return `${API_BASE}/lamps/download/spectrum/${encodeURIComponent(presetId)}`;
}

export interface SessionLampInfoResponse {
  lamp_id: string;
  name: string;
  total_power_mw: number;
  tlv_acgih: TlvLimits;
  tlv_icnirp: TlvLimits;
  has_ies?: boolean;
  has_spectrum: boolean;
  // Plot fields are merged in from LampPlotsResponse after progressive fetch
  photometric_plot_base64?: string | null;
  photometric_plot_hires_base64?: string | null;
  spectrum_plot_base64?: string | null;
  spectrum_linear_plot_base64?: string | null;
  spectrum_log_plot_base64?: string | null;
  spectrum_plot_hires_base64?: string | null;
  spectrum_linear_plot_hires_base64?: string | null;
  spectrum_log_plot_hires_base64?: string | null;
}

export async function getSessionLampInfo(
  lampId: string,
): Promise<SessionLampInfoResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/info`);
}

/**
 * Get the canonical embedded files (IES + spectrum + content hash) for a
 * session lamp. Base for client-side custom-lamp library entries and
 * hash-based re-linking on load. Session header + expiry retry are handled
 * by `request()`/`baseRequest()` for any `/session`-prefixed endpoint.
 */
export async function getSessionLampFiles(
  lampId: string,
): Promise<LampFilesResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/files`);
}

export interface LampPlotsResponse {
  lamp_id: string;
  photometric_plot_base64: string | null;
  photometric_plot_hires_base64: string | null;
  spectrum_plot_base64: string | null;
  spectrum_linear_plot_base64: string | null;
  spectrum_log_plot_base64: string | null;
  spectrum_plot_hires_base64: string | null;
  spectrum_linear_plot_hires_base64: string | null;
  spectrum_log_plot_hires_base64: string | null;
}

export async function getSessionLampPlots(
  lampId: string,
  spectrumScale: 'linear' | 'log' = 'linear',
  theme: 'light' | 'dark' = 'dark',
  dpi: number = 150,
  includeHires: boolean = true
): Promise<LampPlotsResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/info/plots?spectrum_scale=${spectrumScale}&theme=${theme}&dpi=${dpi}&include_hires=${includeHires}`);
}

// ============================================================
// Advanced Lamp Settings
// ============================================================

export type ScalingMethod = 'factor' | 'max' | 'total' | 'center';
export type IntensityUnits = 'mW/sr' | 'uW/cm2';

export interface AdvancedLampSettingsResponse {
  lamp_id: string;
  total_power_mw: number;
  max_irradiance: number;  // uW/cm²
  center_irradiance: number;  // uW/cm²
  scaling_factor: number;
  intensity_units: IntensityUnits;
  source_width: number | null;
  source_length: number | null;
  source_depth: number | null;
  source_density: number;
  photometric_distance: number | null;
  num_points: [number, number];  // [num_u, num_v] grid points
  has_intensity_map: boolean;
  housing_width: number | null;
  housing_length: number | null;
  housing_height: number | null;
  photometric_axis: PhotometricAxisToken;
  photometric_depth: number;
  mount_face: HousingFaceToken;
  housing_roll: HousingRoll;
  emitter_offset: EmitterOffset | null;
}

export interface SurfacePlotResponse {
  plot_base64: string;
  has_intensity_map: boolean;
}

export interface AdvancedLampUpdate {
  scaling_method?: ScalingMethod;
  scaling_value?: number;
  intensity_units?: IntensityUnits;
  source_width?: number;
  source_length?: number;
  source_depth?: number;
  source_density?: number;
  housing_width?: number;
  housing_length?: number;
  housing_height?: number;
  photometric_axis?: PhotometricAxisToken;
  photometric_depth?: number;
  mount_face?: HousingFaceToken;
  housing_roll?: HousingRoll;
  emitter_offset?: EmitterOffset | null;
}

export async function getSessionLampAdvancedSettings(
  lampId: string
): Promise<AdvancedLampSettingsResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/advanced-settings`);
}

export async function getSessionLampSurfacePlot(
  lampId: string,
  theme: 'light' | 'dark' = 'dark',
  dpi: number = 100
): Promise<SurfacePlotResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/surface-plot?theme=${theme}&dpi=${dpi}`);
}

export interface SimplePlotResponse {
  plot_base64: string;
}

export async function getSessionLampGridPointsPlot(
  lampId: string,
  theme: 'light' | 'dark' = 'dark',
  dpi: number = 100
): Promise<SimplePlotResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/grid-points-plot?theme=${theme}&dpi=${dpi}`);
}

export async function getSessionLampIntensityMapPlot(
  lampId: string,
  theme: 'light' | 'dark' = 'dark',
  dpi: number = 100
): Promise<SimplePlotResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/intensity-map-plot?theme=${theme}&dpi=${dpi}`);
}

export async function updateSessionLampAdvanced(
  lampId: string,
  updates: AdvancedLampUpdate
): Promise<{ success: boolean; state_hashes?: StateHashes }> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}`, {
    method: 'PATCH',
    body: JSON.stringify(updates)
  });
}


// ============================================================
// Lamp Photometric Web Data (for 3D visualization)
// ============================================================

export interface PhotometricWebData {
  vertices: number[][];  // [[x, y, z], ...]
  triangles: number[][]; // [[i, j, k], ...]
  aim_line: number[][];  // [[start_x, start_y, start_z], [end_x, end_y, end_z]]
  surface_points: number[][];  // [[x, y, z], ...]
  fixture_bounds: number[][] | null;  // [[x, y, z], ...] 8 corners or null
  color: string;
}

export interface PhotometricWebRequest {
  preset_id: string;
  scaling_factor?: number;
  units?: LengthUnit;
  // Optional source settings for surface point visualization
  source_density?: number;
  source_width?: number;
  source_length?: number;
}

export async function getPhotometricWeb(params: PhotometricWebRequest): Promise<PhotometricWebData> {
  const body: Record<string, unknown> = {
    preset_id: params.preset_id,
    scaling_factor: params.scaling_factor ?? 1.0,
    units: params.units ?? DEFAULT_UNITS,
  };
  // Only include source settings if provided
  if (params.source_density !== undefined) body.source_density = params.source_density;
  if (params.source_width !== undefined) body.source_width = params.source_width;
  if (params.source_length !== undefined) body.source_length = params.source_length;

  return request('/lamps/photometric-web', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

export async function getSessionLampPhotometricWeb(lampId: string): Promise<PhotometricWebData> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/photometric-web`, {
    method: 'GET'
  });
}

// ============================================================
// Lamp File Uploads
// ============================================================

export interface IESUploadResponse {
  success: boolean;
  message: string;
  has_ies_file: boolean;
  has_spectrum?: boolean;
  filename?: string;
  state_hashes?: StateHashes;
}

export async function uploadSessionLampIES(
  lampId: string,
  file: File,
  _isRetry: boolean = false
): Promise<IESUploadResponse> {
  const formData = new FormData();
  formData.append('file', file);

  const endpoint = `/session/lamps/${encodeURIComponent(lampId)}/ies`;
  const url = `${API_BASE}${endpoint}`;
  const currentSessionId = sessionState.getSessionId();
  const currentToken = sessionState.getToken();

  // Include session ID and Authorization headers
  const headers: Record<string, string> = {};
  if (currentSessionId) {
    headers['X-Session-ID'] = currentSessionId;
  }
  if (currentToken) {
    headers['Authorization'] = `Bearer ${currentToken}`;
  }

  const response = await fetch(url, {
    method: 'POST',
    body: formData,
    headers,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    const error = new ApiError(response.status, text || 'IES upload failed');

    // Session recovery for uploads
    if (!_isRetry && await handleSessionRecovery(error, endpoint, _isRetry)) {
      return uploadSessionLampIES(lampId, file, true);
    }

    throw error;
  }

  return response.json();
}

// ============================================================
// Spectrum Parsing (stateless, no session required)
// ============================================================

export interface ParsedSpectrumSeries {
  index: number;
  label: string;
  intensities: number[];
  peak_wavelength: number;
  acgih_skin: number | null;
  acgih_eye: number | null;
  icnirp: number | null;
}

export interface ParsedSpectrumFile {
  wavelengths: number[];
  series: ParsedSpectrumSeries[];
  num_series: number;
  wavelength_range: [number, number];
}

export async function parseSpectrumFile(file: File): Promise<ParsedSpectrumFile> {
  const formData = new FormData();
  formData.append('file', file);

  const url = `${API_BASE}/spectrum/parse`;

  const response = await fetch(url, {
    method: 'POST',
    body: formData,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(response.status, text || 'Spectrum parse failed');
  }

  return response.json();
}

/**
 * Compute a canonical content hash for an IES file plus optional spectrum
 * file, without persisting anything server-side. Used to detect duplicate
 * custom lamps before upload. Stateless — no session header required.
 */
export async function getLampContentHash(
  iesFile: File,
  spectrumFile?: File,
  columnIndex?: number
): Promise<ContentHashResponse> {
  const formData = new FormData();
  formData.append('ies_file', iesFile);
  if (spectrumFile) {
    formData.append('spectrum_file', spectrumFile);
  }

  const params = columnIndex ? `?column=${columnIndex}` : '';
  const url = `${API_BASE}/lamps/content-hash${params}`;

  const response = await fetch(url, {
    method: 'POST',
    body: formData,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(response.status, text || 'Content hash request failed');
  }

  return response.json();
}

/**
 * Stateless beam-direction analysis of an IES file for the orientation
 * picker (`POST /lamps/analyze-ies`). No session header required.
 */
export async function analyzeLampIes(iesFile: File): Promise<IesAnalysisResponse> {
  const formData = new FormData();
  formData.append('ies_file', iesFile);

  const response = await fetch(`${API_BASE}/lamps/analyze-ies`, {
    method: 'POST',
    body: formData,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(response.status, text || 'IES analysis request failed');
  }

  return response.json();
}

/** Photometric polar plot of an IES file that isn't attached to a lamp yet. */
export async function plotLampIes(iesFile: File, theme: 'light' | 'dark' = 'dark'): Promise<IesPlotResponse> {
  const formData = new FormData();
  formData.append('ies_file', iesFile);

  const response = await fetch(`${API_BASE}/lamps/ies-plot?theme=${theme}`, {
    method: 'POST',
    body: formData,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(response.status, text || 'IES plot request failed');
  }

  return response.json();
}

export async function uploadSessionLampSpectrum(
  lampId: string,
  file: File,
  _isRetry: boolean = false,
  columnIndex: number = 0,
): Promise<{ success: boolean; peak_wavelength?: number; state_hashes?: StateHashes }> {
  const formData = new FormData();
  formData.append('file', file);

  const columnParam = columnIndex > 0 ? `?column_index=${columnIndex}` : '';
  const endpoint = `/session/lamps/${encodeURIComponent(lampId)}/spectrum${columnParam}`;
  const url = `${API_BASE}${endpoint}`;
  const currentSessionId = sessionState.getSessionId();
  const currentToken = sessionState.getToken();

  const headers: Record<string, string> = {};
  if (currentSessionId) {
    headers['X-Session-ID'] = currentSessionId;
  }
  if (currentToken) {
    headers['Authorization'] = `Bearer ${currentToken}`;
  }

  const response = await fetch(url, {
    method: 'POST',
    body: formData,
    headers,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    const error = new ApiError(response.status, text || 'Spectrum upload failed');

    // Session recovery for uploads
    if (!_isRetry && await handleSessionRecovery(error, endpoint, _isRetry)) {
      return uploadSessionLampSpectrum(lampId, file, true, columnIndex);
    }

    throw error;
  }

  return response.json();
}

export async function removeSessionLampSpectrum(
  lampId: string
): Promise<{ success: boolean; state_hashes?: StateHashes }> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/spectrum`, {
    method: 'DELETE'
  });
}

export async function removeSessionLampIes(
  lampId: string
): Promise<{ success: boolean; state_hashes?: StateHashes }> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/ies`, {
    method: 'DELETE'
  });
}

export interface IntensityMapUploadResponse {
  success: boolean;
  message: string;
  has_intensity_map: boolean;
  dimensions?: [number, number];
}

export async function uploadSessionLampIntensityMap(
  lampId: string,
  file: File,
  _isRetry: boolean = false
): Promise<IntensityMapUploadResponse> {
  const formData = new FormData();
  formData.append('file', file);

  const endpoint = `/session/lamps/${encodeURIComponent(lampId)}/intensity-map`;
  const url = `${API_BASE}${endpoint}`;
  const currentSessionId = sessionState.getSessionId();
  const currentToken = sessionState.getToken();

  const headers: Record<string, string> = {};
  if (currentSessionId) {
    headers['X-Session-ID'] = currentSessionId;
  }
  if (currentToken) {
    headers['Authorization'] = `Bearer ${currentToken}`;
  }

  const response = await fetch(url, {
    method: 'POST',
    body: formData,
    headers,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    const error = new ApiError(response.status, text || 'Intensity map upload failed');

    if (!_isRetry && await handleSessionRecovery(error, endpoint, _isRetry)) {
      return uploadSessionLampIntensityMap(lampId, file, true);
    }

    throw error;
  }

  return response.json();
}

export async function deleteSessionLampIntensityMap(
  lampId: string
): Promise<{ success: boolean }> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/intensity-map`, {
    method: 'DELETE'
  });
}


// ============================================================
// Types used by Session API
// ============================================================

export interface SimulationZoneResult {
  zone_id: string;
  zone_name?: string;
  zone_type: string;
  statistics: {
    min?: number;
    max?: number;
    mean?: number;
    std?: number;
  };
  num_points?: number[];  // [num_x, num_y] or [num_x, num_y, num_z]
  values?: number[][] | number[][][];  // 2D for planes, 3D for volumes
  limits?: Record<string, ZoneLimit> | null;
}

// ============================================================
// Efficacy Data (guv-calcs integration)
// ============================================================

export interface PathogenSummary {
  species: string;
  log1_seconds?: number | null;
  log2_seconds?: number | null;
  log3_seconds?: number | null;
}

export interface EfficacySummaryResponse {
  pathogens: PathogenSummary[];
  wavelength: number;
  fluence: number;
}

export interface EfficacyTableResponse {
  columns: string[];
  rows: unknown[][];
  count: number;
}

export interface EfficacyStatsResponse {
  each_uv_median: number;
  each_uv_min: number;
  each_uv_max: number;
  pathogen_count: number;
  wavelength?: number | null;
  medium: string;
}

export interface EfficacyExploreResponse {
  categories: string[];
  mediums: string[];
  wavelengths: number[];
  table: EfficacyTableResponse;
}

export async function getEfficacySpecies(params?: { wavelength?: number; medium?: string }): Promise<Record<string, string[]>> {
  const searchParams = new URLSearchParams();
  if (params?.wavelength != null) searchParams.append('wavelength', String(params.wavelength));
  if (params?.medium) searchParams.append('medium', params.medium);
  const qs = searchParams.toString();
  return request(`/efficacy/species${qs ? `?${qs}` : ''}`);
}

export async function getEfficacyExploreData(fluence?: number): Promise<EfficacyExploreResponse> {
  return request('/efficacy/explore', {
    method: 'POST',
    body: JSON.stringify({ fluence: fluence ?? null })
  });
}

export async function getEfficacyCategories(): Promise<string[]> {
  return request('/efficacy/categories');
}

export async function getEfficacyMediums(): Promise<string[]> {
  return request('/efficacy/mediums');
}

export async function getEfficacyWavelengths(medium?: string): Promise<number[]> {
  const params = medium ? `?medium=${encodeURIComponent(medium)}` : '';
  return request(`/efficacy/wavelengths${params}`);
}

export async function getEfficacySummary(
  fluence: number,
  wavelength?: number
): Promise<EfficacySummaryResponse> {
  return request('/efficacy/summary', {
    method: 'POST',
    body: JSON.stringify({ fluence, wavelength })
  });
}

export async function getEfficacyTable(params: {
  fluence: number;
  wavelength?: number;
  medium?: string;
  category?: string;
}): Promise<EfficacyTableResponse> {
  return request('/efficacy/table', {
    method: 'POST',
    body: JSON.stringify(params)
  });
}

export async function getEfficacyStats(params: {
  fluence: number;
  wavelength?: number;
  medium?: string;
}): Promise<EfficacyStatsResponse> {
  return request('/efficacy/stats', {
    method: 'POST',
    body: JSON.stringify({
      fluence: params.fluence,
      wavelength: params.wavelength,
      medium: params.medium || 'Aerosol'
    })
  });
}

// ============================================================
// Session API - Real-time sync with persistent backend Room
// ============================================================

export interface SessionRoomConfig {
  x: number;
  y: number;
  z: number;
  /** Floor-plan vertices for polygon rooms; when set, x/y are the bounding-box extents. */
  polygon?: [number, number][];
  units?: LengthUnit;
  precision: number;
  standard: GuvStandard;
  enable_reflectance: boolean;
  reflectances?: SurfaceReflectances;
  reflectance_x_spacings?: Record<string, number>;
  reflectance_y_spacings?: Record<string, number>;
  reflectance_x_num_points?: Record<string, number>;
  reflectance_y_num_points?: Record<string, number>;
  reflectance_max_num_passes?: number;
  reflectance_threshold?: number;
  air_changes: number;
  ozone_decay_constant: number;
  /** Absent = leave unchanged on update; null = clear. */
  ashrae241?: Ashrae241Inputs | null;
  colormap: string;
}

export interface SessionLampInput {
  id?: string;
  name?: string;
  lamp_type: 'krcl_222' | 'lp_254' | 'other';
  preset_id?: string;
  wavelength?: number;
  x: number;
  y: number;
  z: number;
  angle?: number;
  aimx: number;
  aimy: number;
  aimz: number;
  tilt?: number;
  orientation?: number;
  scaling_factor: number;
  enabled: boolean;
  photometric_axis?: PhotometricAxisToken;
  photometric_depth?: number;
  mount_face?: HousingFaceToken;
  housing_roll?: HousingRoll;
  emitter_offset?: EmitterOffset | null;
}

export interface SessionZoneInput {
  id?: string;
  name?: string;
  type: 'plane' | 'volume' | 'point';
  enabled: boolean;
  isStandard: boolean;
  dose: boolean;
  hours: number;
  minutes: number;
  seconds: number;
  // Plane-specific
  height?: number;
  x1?: number;
  x2?: number;
  y1?: number;
  y2?: number;
  // Volume-specific
  x_min?: number;
  x_max?: number;
  y_min?: number;
  y_max?: number;
  z_min?: number;
  z_max?: number;
  // Point-specific
  x?: number;
  y?: number;
  z?: number;
  aim_x?: number;
  aim_y?: number;
  aim_z?: number;
  // Resolution
  num_x?: number;
  num_y?: number;
  num_z?: number;
  x_spacing?: number;
  y_spacing?: number;
  z_spacing?: number;
  offset?: boolean;
  // Plane calculation options
  calc_mode?: string;
  ref_surface?: 'xy' | 'xz' | 'yz';
  direction?: number;
  horiz?: boolean;
  vert?: boolean;
  use_normal?: boolean;
  fov_vert?: number;
  fov_horiz?: number;
  view_direction?: [number, number, number];
  view_target?: [number, number, number];
  // Display
  display_mode?: string;
}

export interface SessionInitRequest {
  room: SessionRoomConfig;
  lamps: SessionLampInput[];
  zones: SessionZoneInput[];
  objects?: SessionObjectInput[];
}

export interface SessionInitResponse {
  success: boolean;
  message: string;
  lamp_count: number;
  zone_count: number;
}

export interface SessionCalculateResponse {
  success: boolean;
  calculated_at: string;
  mean_fluence?: number;
  fluence_by_wavelength?: Record<number, number> | null;
  ozone_increase_ppb?: number | null;
  zones: Record<string, SimulationZoneResult>;
  state_hashes?: StateHashes;
}

export interface SessionCreateResponse {
  session_id: string;
  token: string;
}

/**
 * Create a new session with server-generated credentials.
 * This should be called before initSession to get secure session credentials.
 */
export async function createSession(): Promise<SessionCreateResponse> {
  const response = await fetch(`${API_BASE}/session/create`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(response.status, text || 'Failed to create session');
  }

  const data = await response.json();
  // Store credentials in session state
  setSession(data.session_id, data.token);
  return data;
}

/**
 * Initialize a new session with the current project state.
 * This creates the backend Room that will be mutated by subsequent calls.
 */
export async function initSession(req: SessionInitRequest): Promise<SessionInitResponse> {
  const data = await request('/session/init', {
    method: 'POST',
    body: JSON.stringify(req)
  });
  return validateResponse(SessionInitResponseSchema, data, 'initSession');
}

/**
 * Update room configuration on the session.
 */
export async function updateSessionRoom(
  updates: Partial<SessionRoomConfig>
): Promise<Omit<RoomUpdateResponse, 'state_hashes'> & { state_hashes?: StateHashes }> {
  return request('/session/room', {
    method: 'PATCH',
    body: JSON.stringify(updates)
  });
}

/**
 * Add a new lamp to the session.
 */
export async function addSessionLamp(lamp: SessionLampInput): Promise<{ success: boolean; lamp_id: string; has_ies_file?: boolean; state_hashes?: StateHashes }> {
  return request('/session/lamps', {
    method: 'POST',
    body: JSON.stringify(lamp)
  });
}

/**
 * Response from lamp PATCH — includes computed aim point and tilt/orientation.
 */
export interface LampUpdateResponse {
  success: boolean;
  message?: string;
  aimx?: number;
  aimy?: number;
  aimz?: number;
  tilt?: number;
  orientation?: number;
  has_ies_file?: boolean;
  state_hashes?: StateHashes;
}

/**
 * Update an existing lamp in the session.
 */
export async function updateSessionLamp(
  lampId: string,
  updates: Partial<Omit<SessionLampInput, 'id'>>
): Promise<LampUpdateResponse> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}`, {
    method: 'PATCH',
    body: JSON.stringify(updates)
  });
}

/**
 * Delete a lamp from the session.
 */
export async function deleteSessionLamp(lampId: string): Promise<{ success: boolean; state_hashes?: StateHashes }> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}`, {
    method: 'DELETE'
  });
}

/**
 * Compute optimal lamp placement using guv_calcs LampPlacer.
 * Returns position and aim point without mutating the lamp on the backend.
 */
export interface PlaceLampResponse {
  x: number;
  y: number;
  z: number;
  angle: number;
  aimx: number;
  aimy: number;
  aimz: number;
  tilt: number;
  orientation: number;
  mode: string;
  position_index: number;
  position_count: number;
}

export async function placeSessionLamp(
  lampId: string,
  mode?: 'downlight' | 'corner' | 'edge' | 'horizontal',
  positionIndex?: number
): Promise<PlaceLampResponse> {
  const payload: Record<string, unknown> = {};
  if (mode) payload.mode = mode;
  if (positionIndex !== undefined) payload.position_index = positionIndex;
  return request(`/session/lamps/${encodeURIComponent(lampId)}/place`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/**
 * Add a new zone to the session.
 */
export async function addSessionZone(zone: SessionZoneInput): Promise<AddZoneResponse> {
  return request('/session/zones', {
    method: 'POST',
    body: JSON.stringify(zone)
  });
}

/**
 * Update an existing zone in the session.
 * If grid params are provided, backend returns computed values.
 */
export async function updateSessionZone(
  zoneId: string,
  updates: Partial<Pick<SessionZoneInput, 'name' | 'enabled' | 'dose' | 'hours' | 'minutes' | 'seconds' | 'height' | 'offset' | 'calc_mode' | 'ref_surface' | 'direction' | 'horiz' | 'vert' | 'use_normal' | 'fov_vert' | 'fov_horiz' | 'view_direction' | 'view_target' | 'x1' | 'x2' | 'y1' | 'y2' | 'x_min' | 'x_max' | 'y_min' | 'y_max' | 'z_min' | 'z_max' | 'x' | 'y' | 'z' | 'aim_x' | 'aim_y' | 'aim_z' | 'num_x' | 'num_y' | 'num_z' | 'x_spacing' | 'y_spacing' | 'z_spacing'>>
): Promise<SessionZoneUpdateResponse> {
  const data = await request(`/session/zones/${encodeURIComponent(zoneId)}`, {
    method: 'PATCH',
    body: JSON.stringify(updates)
  });
  return validateResponse(SessionZoneUpdateResponseSchema, data, 'updateSessionZone');
}

/**
 * Delete a zone from the session.
 */
export async function deleteSessionZone(zoneId: string): Promise<{ success: boolean; state_hashes?: StateHashes }> {
  return request(`/session/zones/${encodeURIComponent(zoneId)}`, {
    method: 'DELETE'
  });
}

/**
 * Copy a lamp in the session, preserving all backend state (IES, photometry, etc.).
 * The client mints the copy's id; the backend registers it and 409s on collision.
 */
export async function copySessionLamp(lampId: string, newId: string): Promise<{ success: boolean; lamp_id: string; has_ies_file?: boolean; state_hashes?: StateHashes }> {
  return request(`/session/lamps/${encodeURIComponent(lampId)}/copy`, {
    method: 'POST',
    body: JSON.stringify({ new_id: newId } satisfies CopyEntityRequest),
  });
}

/**
 * Copy a zone in the session, preserving all backend state.
 * The client mints the copy's id; the backend registers it and 409s on collision.
 */
export async function copySessionZone(zoneId: string, newId: string): Promise<{ success: boolean; zone_id: string; state_hashes?: StateHashes }> {
  return request(`/session/zones/${encodeURIComponent(zoneId)}/copy`, {
    method: 'POST',
    body: JSON.stringify({ new_id: newId } satisfies CopyEntityRequest),
  });
}

// ============================================================
// Objects (obstacles)
// ============================================================

/**
 * Add an object to the session. The client mints the id (`object-N`); the
 * backend registers exactly that id and 409s on a collision.
 */
export async function addSessionObject(obj: SessionObjectInput): Promise<AddObjectResponse> {
  const data = await request('/session/objects', {
    method: 'POST',
    body: JSON.stringify(obj)
  });
  return validateResponse(AddObjectResponseSchema, data, 'addSessionObject') as AddObjectResponse;
}

/**
 * Update an object. Send `reflectance` and `transmittance` together when
 * either changes so the backend validates the pair (R + T <= 1) atomically.
 * The response echoes the authoritative state.
 */
export async function updateSessionObject(
  objectId: string,
  updates: SessionObjectUpdate
): Promise<SessionObjectUpdateResponse> {
  const data = await request(`/session/objects/${encodeURIComponent(objectId)}`, {
    method: 'PATCH',
    body: JSON.stringify(updates)
  });
  return validateResponse(SessionObjectUpdateResponseSchema, data, 'updateSessionObject') as SessionObjectUpdateResponse;
}

/**
 * Delete an object from the session.
 */
export async function deleteSessionObject(objectId: string): Promise<{ success: boolean; state_hashes?: StateHashes }> {
  return request(`/session/objects/${encodeURIComponent(objectId)}`, {
    method: 'DELETE'
  });
}

/**
 * Copy an object, preserving shape, rotation and per-face optical properties.
 * The client mints the copy's id; the backend registers it and 409s on collision.
 */
export async function copySessionObject(objectId: string, newId: string): Promise<AddObjectResponse> {
  const data = await request(`/session/objects/${encodeURIComponent(objectId)}/copy`, {
    method: 'POST',
    body: JSON.stringify({ new_id: newId } satisfies CopyEntityRequest),
  });
  return validateResponse(AddObjectResponseSchema, data, 'copySessionObject') as AddObjectResponse;
}

/**
 * List the authoritative object state from session.room.objects.
 */
export async function getSessionObjects(): Promise<SessionObjectState[]> {
  const data = await request('/session/objects');
  return (validateResponse(GetObjectsResponseSchema, data, 'getSessionObjects') as { objects: SessionObjectState[] }).objects;
}

/**
 * Current state of a zone from the session (returned by GET /session/zones).
 */
export interface SessionZoneState {
  id: string;
  name?: string;
  type: 'plane' | 'volume' | 'point';
  enabled: boolean;
  is_standard?: boolean;
  num_x?: number;
  num_y?: number;
  num_z?: number;
  x_spacing?: number;
  y_spacing?: number;
  z_spacing?: number;
  offset?: boolean;
  // Plane-specific
  calc_mode?: string;
  height?: number;
  x1?: number;
  x2?: number;
  y1?: number;
  y2?: number;
  horiz?: boolean;
  vert?: boolean;
  use_normal?: boolean;
  fov_vert?: number;
  fov_horiz?: number;
  view_direction?: [number, number, number];
  view_target?: [number, number, number];
  direction?: number;
  ref_surface?: string;
  v_positive_direction?: boolean;
  dose?: boolean;
  hours?: number;
  minutes?: number;
  seconds?: number;
  // Volume-specific
  x_min?: number;
  x_max?: number;
  y_min?: number;
  y_max?: number;
  z_min?: number;
  z_max?: number;
  // Point-specific
  x?: number;
  y?: number;
  z?: number;
  aim_x?: number;
  aim_y?: number;
  aim_z?: number;
  // Display
  display_mode?: string;
}

export interface GetSessionZonesResponse {
  zones: SessionZoneState[];
}

/**
 * Get current zone state from session.room.calc_zones.
 * Returns authoritative zone state from guv_calcs after room property changes.
 */
export async function getSessionZones(): Promise<GetSessionZonesResponse> {
  return request('/session/zones');
}

/**
 * Run calculation on the session Room.
 * Uses the existing Room with all current lamps and zones.
 */
export interface CalculationEstimate {
  estimated_seconds: number;
  grid_points: number;
  lamp_count: number;
  reflectance_enabled: boolean;
  reflectance_passes: number;
  memory_percent: number;
  max_seconds: number;
  time_percent: number;
}

/**
 * Get estimated calculation time and resource usage.
 * Call before calculate() to show a progress indicator.
 */
export async function getCalculationEstimate(): Promise<CalculationEstimate> {
  return request('/session/calculate/estimate');
}

/**
 * Get current state hashes from the backend.
 * Used for staleness detection — comparing current vs last-calculated hashes.
 */
export async function getStateHashes(): Promise<StateHashes> {
  return request('/session/state-hashes');
}

// ============================================================
// Reflectance Surfaces
// ============================================================

export interface SurfaceInfo {
  x_spacing: number;
  y_spacing: number;
  num_x: number;
  num_y: number;
}

export interface ReflectanceSurfacesResponse {
  surfaces: Record<string, SurfaceInfo>;
}

/**
 * Fetch per-surface reflectance grid info from the backend.
 * Returns spacing and num_points for each surface.
 */
export async function getReflectanceSurfaces(): Promise<ReflectanceSurfacesResponse> {
  return request('/session/room/surfaces');
}

// ============================================================
// Unit Conversion
// ============================================================

export interface SetUnitsLampCoords {
  x: number;
  y: number;
  z: number;
  aimx: number;
  aimy: number;
  aimz: number;
  source_width?: number | null;
  source_length?: number | null;
  source_depth?: number | null;
  housing_width?: number | null;
  housing_length?: number | null;
  housing_height?: number | null;
  photometric_depth?: number | null;
  emitter_offset?: EmitterOffset | null;
}

export interface SetUnitsZoneCoords {
  height?: number | null;
  x1?: number | null;
  x2?: number | null;
  y1?: number | null;
  y2?: number | null;
  x_min?: number | null;
  x_max?: number | null;
  y_min?: number | null;
  y_max?: number | null;
  z_min?: number | null;
  z_max?: number | null;
  num_x?: number | null;
  num_y?: number | null;
  num_z?: number | null;
  x_spacing?: number | null;
  y_spacing?: number | null;
  z_spacing?: number | null;
  // Point-specific (position and aim point)
  x?: number | null;
  y?: number | null;
  z?: number | null;
  aim_x?: number | null;
  aim_y?: number | null;
  aim_z?: number | null;
}

export interface SetUnitsResponse {
  success: boolean;
  units: LengthUnit;
  room: RoomGeometry;
  lamps: Record<string, SetUnitsLampCoords>;
  zones: Record<string, SetUnitsZoneCoords>;
  objects?: Record<string, SetUnitsObjectCoords>;
  reflectance_spacings?: Record<string, { x: number; y: number }> | null;
  reflectance_num_points?: Record<string, { x: number; y: number }> | null;
  state_hashes?: StateHashes;
}

/**
 * Change the unit system for the session.
 * Permanently converts all dimensions (room, lamps, zones) via room.set_units().
 * Returns all converted coordinates so the frontend can update its stores.
 */
export async function setSessionUnits(units: LengthUnit): Promise<SetUnitsResponse> {
  return request('/session/units', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ units }),
  });
}

// ============================================================
// Calculation
// ============================================================

export async function calculateSession(): Promise<SessionCalculateResponse> {
  const data = await request('/session/calculate', {
    method: 'POST'
  });
  const response = validateResponse(CalculateResponseSchema, data, 'calculateSession') as SessionCalculateResponse;
  // Polygon rooms: cells outside the outline arrive as null. Store them as NaN
  // so the values grids stay number[][] / number[][][] and renderers can test
  // Number.isFinite() to skip holes.
  for (const zone of Object.values(response.zones ?? {})) {
    if (zone.values) zone.values = holesToNaN(zone.values as unknown[]) as typeof zone.values;
  }
  return response;
}

function holesToNaN(values: unknown[]): unknown[] {
  return values.map((v) => (Array.isArray(v) ? holesToNaN(v) : v === null ? NaN : v));
}

/**
 * Get a CSV report from the session Room.
 * Room must have been calculated first.
 */
export async function getSessionReport(): Promise<Blob> {
  return requestBlob('/session/report');
}

/**
 * Generate the designed PDF report for the session. Returns the PDF blob.
 */
export async function postSessionReportPdf(body: ReportRequest): Promise<Blob> {
  // Blob requests don't get the JSON content type automatically; the body is JSON here.
  return requestBlob('/session/report/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Get current session status (for debugging).
 */
export async function getSessionStatus(): Promise<{
  active: boolean;
  message?: string;
  room?: { dimensions: number[]; units: string; standard: string };
  lamp_count?: number;
  zone_count?: number;
}> {
  return request('/session/status');
}

/**
 * Export a single zone's data as CSV.
 * Uses zone.export() from guv_calcs which produces properly formatted CSV.
 */
export async function getSessionZoneExport(zoneId: string): Promise<Blob> {
  return requestBlob(`/session/zones/${encodeURIComponent(zoneId)}/export`);
}

/**
 * Export all results as a ZIP file.
 * Uses room.export_zip() from guv_calcs which includes project file and all zone CSVs,
 * and with `include_plots` each plane's image, drawn in its plot style when given.
 */
export async function getSessionExportZip(options: Partial<ExportRequest> = {}): Promise<Blob> {
  // Blob requests don't get the JSON content type automatically
  return requestBlob('/session/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
}

// ============================================================
// Disinfection Data
// ============================================================

export interface DisinfectionRow {
  species: string;
  seconds_to_90: number | null;
  seconds_to_99: number | null;
  seconds_to_99_9: number | null;
}

export interface DisinfectionTableResponse {
  rows: DisinfectionRow[];
  air_changes: number;
  fluence: number;
}

export interface SurvivalPlotResponse {
  image_base64: string;
  content_type: string;
}

/**
 * Get disinfection time data for key pathogens.
 */
export async function getDisinfectionTable(zoneId: string = 'WholeRoomFluence', species?: string[]): Promise<DisinfectionTableResponse> {
  const params = new URLSearchParams({ zone_id: zoneId });
  if (species?.length) {
    params.append('species', species.join(','));
  }
  return request(`/session/disinfection-table?${params.toString()}`);
}

export interface ZonePlotResponse {
  image_base64: string;
  content_type: string;
}

/**
 * Get zone plot as base64 image.
 */
export async function getZonePlot(
  zoneId: string,
  theme: 'light' | 'dark' = 'dark',
  dpi: number = 100
): Promise<ZonePlotResponse> {
  return request(`/session/zones/${encodeURIComponent(zoneId)}/plot?theme=${theme}&dpi=${dpi}`);
}

/**
 * Get survival plot as base64 image.
 */
export async function getSurvivalPlot(
  zoneId: string = 'WholeRoomFluence',
  theme: 'light' | 'dark' = 'dark',
  dpi: number = 100,
  species?: string[]
): Promise<SurvivalPlotResponse> {
  const params = new URLSearchParams({ zone_id: zoneId, theme, dpi: String(dpi) });
  if (species?.length) {
    params.append('species', species.join(','));
  }
  return request(`/session/survival-plot?${params.toString()}`);
}

// ============================================================
// Project Save/Load
// ============================================================

/**
 * Save the session Project to .guv format.
 * Uses Project.save() from guv_calcs which produces a JSON file with version info.
 */
export async function saveSession(): Promise<string> {
  return requestText('/session/save');
}

/**
 * Load a session Project from .guv file data.
 * Uses Project.load() from guv_calcs to parse the file.
 * Returns the full room state so the frontend can update its store.
 * Accepts raw JSON string to avoid redundant parse/stringify cycle.
 */
export async function loadSession(rawJson: string): Promise<LoadSessionResponse> {
  const data = await request('/session/load', {
    method: 'POST',
    body: rawJson
  });
  return validateResponse(LoadSessionResponseSchema, data, 'loadSession');
}

// ============================================================
// Safety Compliance Check (check_lamps)
// ============================================================

export interface LampComplianceResultResponse {
  lamp_id: string;
  lamp_name: string;
  skin_dose_max: number;
  eye_dose_max: number;
  skin_tlv: number;
  eye_tlv: number;
  skin_dimming_required: number;
  eye_dimming_required: number;
  is_skin_compliant: boolean;
  is_eye_compliant: boolean;
  skin_near_limit: boolean;
  eye_near_limit: boolean;
  missing_spectrum: boolean;
}

export interface SafetyWarningResponse {
  level: 'info' | 'warning' | 'error';
  message: string;
  lamp_id?: string | null;
}

export interface CheckLampsResponse {
  status: 'compliant' | 'non_compliant' | 'compliant_with_dimming' | 'non_compliant_even_with_dimming';
  lamp_results: Record<string, LampComplianceResultResponse>;
  warnings: SafetyWarningResponse[];
  max_skin_dose: number;
  max_eye_dose: number;
  is_skin_compliant: boolean;
  is_eye_compliant: boolean;
  skin_near_limit: boolean;
  eye_near_limit: boolean;
  skin_dimming_for_compliance?: number | null;
  eye_dimming_for_compliance?: number | null;
  /** Spectrum-weighted exposure as a fraction of the skin/eye TLV under each standard; keys ACGIH, ICNIRP. */
  tlv_fraction_by_standard?: Record<string, { skin: number; eye: number }>;
}

/**
 * Run safety compliance check on all lamps in the session.
 * Uses room.check_lamps() from guv_calcs for comprehensive safety analysis.
 */
export async function checkLampsSession(): Promise<CheckLampsResponse> {
  const data = await request('/session/check-lamps', {
    method: 'POST'
  });
  return validateResponse(CheckLampsResponseSchema, data, 'checkLampsSession') as CheckLampsResponse;
}

/**
 * ASHRAE 241 verdicts for the session's room; null when the room has no
 * ASHRAE 241 inputs. Throws ApiError(423) while a calculation holds the session.
 */
export async function getAshrae241Result(): Promise<Ashrae241Result | null> {
  return request<Ashrae241Result | null>('/session/ashrae241');
}

// Static tables: one fetch per page load, retried after a failure.
let _ashrae241SpaceTypesPromise: Promise<Ashrae241SpaceTypes> | null = null;

export function getAshrae241SpaceTypes(): Promise<Ashrae241SpaceTypes> {
  if (!_ashrae241SpaceTypesPromise) {
    const pending = request<Ashrae241SpaceTypes>('/ashrae241/space-types');
    _ashrae241SpaceTypesPromise = pending;
    pending.catch(() => {
      if (_ashrae241SpaceTypesPromise === pending) _ashrae241SpaceTypesPromise = null;
    });
  }
  return _ashrae241SpaceTypesPromise;
}

/**
 * Check lamp and zone positions against room boundaries.
 * Lightweight pre-calculation check — does not require calculated zones.
 */
export async function checkPositions(): Promise<PositionWarningsResponse> {
  const data = await request('/session/check-positions', {
    method: 'POST'
  });
  return validateResponse(PositionWarningsResponseSchema, data, 'checkPositions') as PositionWarningsResponse;
}

/**
 * Nudge all out-of-bounds lamps and zones into the room.
 * Returns new positions for every item that moved, plus state hashes.
 */
export async function nudgeIntoBounds(): Promise<NudgeIntoBoundsResponse> {
  const data = await request('/session/nudge-into-bounds', {
    method: 'POST'
  });
  return validateResponse(NudgeIntoBoundsResponseSchema, data, 'nudgeIntoBounds') as NudgeIntoBoundsResponse;
}
