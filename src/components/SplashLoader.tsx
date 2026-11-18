import React, { useState, useEffect, useRef } from 'react';

interface SplashLoaderProps {
  onComplete: () => void;
  durationSeconds?: number;
}

export const SplashLoader: React.FC<SplashLoaderProps> = ({
  onComplete,
  durationSeconds = 6,
}) => {
  const [percent, setPercent] = useState<number>(0);
  const [statusText, setStatusText] = useState<string>('Loading, please wait...');
  const animFrameRef = useRef<number | null>(null);
  const onCompleteRef = useRef(onComplete);
  const startTimeRef = useRef<number>(Date.now());
  const completedRef = useRef<boolean>(false);

  useEffect(() => {
    onCompleteRef.current = onComplete;
  }, [onComplete]);

  useEffect(() => {
    const duration = durationSeconds * 1000; // 6000ms default

    function updateLoader() {
      const elapsed = Date.now() - startTimeRef.current;
      const currentPercent = Math.min((elapsed / duration) * 100, 100);

      setPercent(Math.floor(currentPercent));

      if (currentPercent < 100) {
        animFrameRef.current = requestAnimationFrame(updateLoader);
      } else {
        if (!completedRef.current) {
          completedRef.current = true;
          setStatusText('Loading Complete!');
          setPercent(100);
          setTimeout(() => {
            onCompleteRef.current();
          }, 300);
        }
      }
    }

    animFrameRef.current = requestAnimationFrame(updateLoader);

    return () => {
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
      }
    };
  }, [durationSeconds]);

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: '#ffffff',
        backgroundImage: 'radial-gradient(circle at center, rgba(255, 255, 255, 0.82) 0%, rgba(245, 248, 255, 0.95) 100%), url("/assets/aistudio/file_00000000b48481faaf45b379097d9030_b59b22ac.png")',
        backgroundRepeat: 'no-repeat',
        backgroundPosition: 'center center',
        backgroundSize: 'min(500px, 90vw)',
        fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        margin: 0,
        padding: '20px',
      }}
    >
      {/* Progress bar loader by its own (no enclosing container card/box) */}
      <div
        style={{
          width: 'min(380px, 88vw)',
          textAlign: 'center',
          margin: '0 auto',
        }}
      >
        {/* Loading status text */}
        <div
          style={{
            fontSize: '15px',
            fontWeight: 800,
            color: '#0f172a',
            marginBottom: '12px',
            letterSpacing: '-0.01em',
            textShadow: '0 1px 3px rgba(255, 255, 255, 0.9)',
          }}
        >
          {statusText}
        </div>

        {/* Outer progress bar */}
        <div
          style={{
            width: '100%',
            height: '10px',
            background: 'rgba(226, 232, 240, 0.85)',
            borderRadius: '999px',
            overflow: 'hidden',
            boxShadow: '0 2px 4px rgba(0, 0, 0, 0.08), inset 0 1px 2px rgba(0, 0, 0, 0.06)',
          }}
        >
          {/* Animated gradient progress fill */}
          <div
            style={{
              width: `${percent}%`,
              height: '100%',
              background: 'linear-gradient(90deg, #0052cc, #00a3ff, #7c3aed)',
              borderRadius: '999px',
              transition: 'width 0.08s ease-out',
              boxShadow: '0 0 12px rgba(0, 163, 255, 0.6)',
            }}
          />
        </div>

        {/* Percentage indicator & subtitle */}
        <div
          style={{
            marginTop: '10px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontSize: '12px',
            fontWeight: 700,
            color: '#334155',
            textShadow: '0 1px 2px rgba(255, 255, 255, 0.8)',
          }}
        >
          <span>Vidziko Data Hub</span>
          <span style={{ color: '#0052cc', fontWeight: 800, fontSize: '13px' }}>{percent}%</span>
        </div>
      </div>
    </div>
  );
};
