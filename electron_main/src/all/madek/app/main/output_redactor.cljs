(ns madek.app.main.output-redactor
  "Chunk-safe secret redaction for child-process output streams.")

(defn redact-text [text secret]
  (if (seq secret)
    (.join (.split text secret) "***redacted***")
    text))

(defn make-redactor
  "Per-stream redactor. The secret must never be persisted, even when the child
  echoes it split across two `data` events, so the last (length - 1) characters
  are held back until more output or the end of the stream arrives.
  `push` and `flush` return text that is safe to emit."
  [get-secret]
  (let [pending (atom "")]
    {:push (fn [chunk]
             (let [secret (str (get-secret))
                   text (redact-text (str @pending chunk) secret)
                   keep (max 0 (dec (count secret)))
                   cut (max 0 (- (count text) keep))]
               (reset! pending (subs text cut))
               (subs text 0 cut)))
     :flush (fn []
              (let [text (redact-text @pending (str (get-secret)))]
                (reset! pending "")
                text))}))
