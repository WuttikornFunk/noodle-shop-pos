// The pictures of the dishes, for the manager's lists. Decoration only: when
// they cannot be read, the lists show the drawn icon and nothing else changes.

import { useEffect, useState } from 'react'
import { menuImageUrl } from '../customer/menu-model'
import { supabase } from '../lib/supabase'

/** item id -> /menu/{file} */
export type Pictures = ReadonlyMap<number, string>
export const NO_PICTURES: Pictures = new Map()

export function picturesOf(rows: readonly { id: number; image_path: string | null }[]): Pictures {
  const pictures = new Map<number, string>()
  for (const { id, image_path } of rows) {
    const url = menuImageUrl(image_path)
    if (url !== null) pictures.set(id, url)
  }
  return pictures
}

export function usePictures(): Pictures {
  const [pictures, setPictures] = useState(NO_PICTURES)
  useEffect(() => {
    let gone = false
    void supabase
      .from('menu_items')
      .select('id, image_path')
      .then(({ data }) => {
        if (!gone && data) setPictures(picturesOf(data))
      })
    return () => {
      gone = true
    }
  }, [])
  return pictures
}
