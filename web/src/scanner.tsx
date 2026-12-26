import jsQR from 'jsqr'
import { useEffect, useRef, useState } from 'react'

export function Scanner({ onCode, onClose }: { onCode: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState('')
  const found = useRef(onCode)
  found.current = onCode
  useEffect(() => {
    let stream: MediaStream | undefined, timer: ReturnType<typeof setTimeout>, stopped = false
    const canvas = document.createElement('canvas')
    const pen = canvas.getContext('2d', { willReadFrequently: true })!
    const look = () => {
      if (stopped) return
      const { videoWidth: width, videoHeight: height } = video.current!
      if (width) {
        canvas.width = width; canvas.height = height
        pen.drawImage(video.current!, 0, 0)
        const code = jsQR(pen.getImageData(0, 0, width, height).data, width, height)
        if (code?.data) return found.current(code.data)
      }
      timer = setTimeout(look, 150)
    }
    navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'environment' } }).then(async (opened) => {
      if (stopped) return opened.getTracks().forEach((track) => track.stop())
      stream = opened
      video.current!.srcObject = opened
      await video.current!.play()
      look()
    }).catch(() => setError('The camera did not open. Allow the camera for this app and try again.')) ?? setError('This browser does not allow the camera here.')
    return () => { stopped = true; clearTimeout(timer); stream?.getTracks().forEach((track) => track.stop()) }
  }, [])
  return (
    <div className="scanner">
      <video ref={video} muted playsInline />
      <div className="frame" aria-hidden />
      <p>{error || 'Point the camera at the shop’s QR code'}</p>
      <button onClick={onClose}>Cancel</button>
    </div>
  )
}
