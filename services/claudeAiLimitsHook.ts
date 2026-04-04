import { useEffect, useState } from 'react'
import {
  type AutarchAILimits,
  currentLimits,
  statusListeners,
} from './autarchAiLimits.js'

export function useAutarchAiLimits(): AutarchAILimits {
  const [limits, setLimits] = useState<AutarchAILimits>({ ...currentLimits })

  useEffect(() => {
    const listener = (newLimits: AutarchAILimits) => {
      setLimits({ ...newLimits })
    }
    statusListeners.add(listener)

    return () => {
      statusListeners.delete(listener)
    }
  }, [])

  return limits
}
