import type { Bounds } from './atlas';

export type RegionBand = { latitudeBand: number; longitudeBand: number };
export type LiveMapStatus = {
  status: 'not_loaded' | 'loading' | 'ready' | 'unavailable';
  observedAt: string | null;
  fetchedAt?: string | null;
  attributions?: { label: string; url: string }[];
  attribution: string;
  attributionUrl: string;
};
export type LiveArea = { band: RegionBand; bounds: Bounds; view: Bounds; map: LiveMapStatus };

const bandScale = 20;
const blankMapStatus: LiveMapStatus = {
  status: 'not_loaded', observedAt: null,
  attribution: '© OpenStreetMap contributors', attributionUrl: 'https://www.openstreetmap.org/copyright',
};

export function areaNear(lat: number, lng: number): LiveArea | undefined {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) return;
  const latitudeBand = Math.min(1699, Math.floor(lat * bandScale));
  const longitudeBand = Math.min(3599, Math.floor(lng * bandScale));
  const south = latitudeBand / bandScale;
  const west = longitudeBand / bandScale;
  const north = (latitudeBand + 1) / bandScale;
  const east = (longitudeBand + 1) / bandScale;
  const centerLat = Math.round(lat * 400) / 400;
  const centerLng = Math.round(lng * 400) / 400;
  const latSpan = .009;
  const lngSpan = Math.min(.12, latSpan / Math.max(.08, Math.cos(centerLat * Math.PI / 180)));
  return {
    band: { latitudeBand, longitudeBand },
    bounds: [west, south, east, north],
    view: [Math.max(-180, centerLng - lngSpan), Math.max(-85, centerLat - latSpan),
      Math.min(180, centerLng + lngSpan), Math.min(85, centerLat + latSpan)],
    map: blankMapStatus,
  };
}

export function sameBand(a: LiveArea | undefined, b: LiveArea | undefined) {
  return Boolean(a && b && a.band.latitudeBand === b.band.latitudeBand && a.band.longitudeBand === b.band.longitudeBand);
}

export function findPosition(): Promise<GeolocationPosition> {
  if (!window.isSecureContext || !navigator.geolocation) {
    return Promise.reject(new Error('Open Field Atlas on localhost or HTTPS in a browser with location access.'));
  }
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, (error) => {
      reject(new Error(error.code === error.PERMISSION_DENIED
        ? 'Location access is blocked. Allow it in your browser and system settings to start.'
        : 'Your device has not reported its location. Try again with Wi-Fi or a GPS-capable device.'));
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 });
  });
}
