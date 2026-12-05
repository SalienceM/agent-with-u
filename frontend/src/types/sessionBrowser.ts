export interface BrowserPointer {
  x: number;
  y: number;
  kind?: 'position' | 'hover' | 'click';
  seq?: number;
}

export interface BrowserView {
  url: string; agent: boolean; revision: number; width: number; height: number;
  pointer: BrowserPointer | null; image?: string; hash?: string;
}

export interface BrowserPointerEvent {
  sessionId: string; view: string; width: number; height: number; pointer: BrowserPointer;
}

export interface BrowserSurface {
  request(action: string, args?: Record<string, unknown>): Promise<BrowserView>;
  onPointer(callback: (event: BrowserPointerEvent) => void): () => void;
  zoom: number;
  setZoom(value: number): void;
}
