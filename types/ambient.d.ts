declare module 'react-grid-layout' {
  import type * as React from 'react'
  export interface Layout {
    i: string
    x: number
    y: number
    w: number
    h: number
    minW?: number
    maxW?: number
    minH?: number
    maxH?: number
    static?: boolean
    isDraggable?: boolean
    isResizable?: boolean
  }
  export interface Layouts {
    [breakpoint: string]: Layout[]
  }
  export const Responsive: React.ComponentType<any>
  export function WidthProvider(component: React.ComponentType<any>): React.ComponentType<any>
  const GridLayout: React.ComponentType<any>
  export default GridLayout
}

declare module 'node-fetch' {
  const fetchFn: typeof globalThis.fetch
  export default fetchFn
}

declare module 'vitest' {
  export const describe: any
  export const it: any
  export const expect: any
  export const beforeEach: any
  export const afterEach: any
  export const vi: any
}

declare global {
  interface UserUnsafeMetadata {
    settings?: {
      aiAssistant?: {
        responseStyle?: string
        complexityLevel?: string
        includeCosts?: boolean
        autoSuggestFollowUp?: boolean
      }
      [key: string]: any
    }
    [key: string]: any
  }
}
