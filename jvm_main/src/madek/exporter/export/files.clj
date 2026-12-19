(ns madek.exporter.export.files
  (:require
   [cheshire.core :as cheshire]
   [clojure.java.io :as io]
   [clojure.string :as string]
   [clojure.tools.logging :as logging]
   [json-roa.client.core :as roa]
   [logbug.catcher :as catcher]
   [logbug.debug :as debug :refer [identity-with-logging I> I>>]]
   [logbug.thrown :as thrown]
   [madek.exporter.api :as api]
   [madek.exporter.export.control :as control]
   [madek.exporter.export.progress :as progress]
   [madek.exporter.perf-log :as perf-log]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils :refer [deep-merge presence]])

  (:import
   [java.io File FileOutputStream IOException InputStream InterruptedIOException OutputStream]
   [java.lang InterruptedException]
   [java.net SocketTimeoutException]))
;### title and prefix #########################################################

(defn get-prefix [prefix-meta-key media-resource]
  "Text value of prefix-meta-key, or nil when the entity has no such datum."
  (when-let [meta-datum (-> media-resource
                            (roa/relation :meta-data)
                            (roa/get {:meta_keys (cheshire/generate-string
                                                  [(str prefix-meta-key)])})
                            roa/coll-seq
                            first)]
    (-> meta-datum (roa/get {}) roa/data :value str)))

(defn useableFileName [s]
  "Keep letters, digits, and spaces in a folder-name prefix."
  (.replaceAll (str s) "[^a-zA-Z0-9 ]" ""))

(defn format-prefix
  "useableFileName plus the step-2 options: `prefix_initials` keeps only the
  first char of each word without spaces, `prefix_dashes` replaces runs of
  spaces with `-` (combined: initials joined by `-`)."
  ([s] (format-prefix s (select-keys (:download @state/db)
                                     [:prefix_initials :prefix_dashes])))
  ([s {:keys [prefix_initials prefix_dashes]}]
   (let [s (useableFileName s)]
     (cond
       prefix_initials (->> (string/split (string/trim s) #"\s+")
                            (remove empty?)
                            (map first)
                            (string/join (if prefix_dashes "-" "")))
       prefix_dashes (string/replace (string/trim s) #"\s+" "-")
       :else s))))

(defn path-prefix [prefix-meta-key media-resource]
  "Folder name: formatted meta-key value plus id, `_` plus id when the key is
  set but empty, or the bare id when no prefix key is selected."
  (let [id (-> media-resource roa/data :id)]
    (if-not (presence prefix-meta-key)
      (str id)
      (if-let [v (presence (get-prefix prefix-meta-key media-resource))]
        (str (format-prefix v) "_" id)
        (str "_" id)))))

;### Progress-aware copy ######################################################

(def ^:private ensure-not-cancelled! control/ensure-not-cancelled!)

(def ^:private stream-resume-retries
  "Resume attempts after a truncated data-stream body."
  5)

(def ^:private stream-resume-backoff-ms 200)

(defn- header-ci [headers header-name]
  (when (map? headers)
    (or (get headers header-name)
        (get headers (string/lower-case header-name))
        (some (fn [[k v]]
                (when (and (string? k)
                           (= (string/lower-case k)
                              (string/lower-case header-name)))
                  v))
              headers))))

(defn- header-content-length [response]
  (when-let [raw (header-ci (:headers response) "content-length")]
    (try
      (Long/parseLong (str raw))
      (catch Exception _ nil))))

(defn- parse-content-range
  "Parse `Content-Range: bytes start-end/total` (total may be `*`).
  Returns `{:start :end :total}` with `:total` nil when unknown, or nil when
  the header is malformed: reversed range or an end outside the declared total."
  [response]
  (when-let [raw (header-ci (:headers response) "content-range")]
    (when-let [[_ start end total]
               (re-matches #"(?i)\s*bytes\s+(\d+)-(\d+)/(\d+|\*)\s*" (str raw))]
      (try
        (let [start (Long/parseLong start)
              end (Long/parseLong end)
              total (when-not (= total "*") (Long/parseLong total))]
          (when (and (<= start end) (or (nil? total) (< end total)))
            {:start start :end end :total total}))
        (catch Exception _ nil)))))

(defn- unsatisfied-range-total
  "Total of a `Content-Range: bytes */total` header (the only form a 416 may
  use to confirm completion), or nil."
  [response]
  (when-let [raw (header-ci (:headers response) "content-range")]
    (when-let [[_ total] (re-find #"(?i)^\s*bytes\s+\*/(\d+)\s*$" (str raw))]
      (try
        (Long/parseLong total)
        (catch Exception _ nil)))))

(defn- header-content-range-total [response]
  (or (:total (parse-content-range response))
      (unsatisfied-range-total response)))

(defn- content-range-matches-written?
  "True when a 206 body's (well-formed) Content-Range starts at `written` and
  its Content-Length, when sent, equals the range length."
  [response written]
  (when-let [{:keys [start end]} (parse-content-range response)]
    (let [content-length (header-content-length response)]
      (and (= start written)
           (or (nil? content-length)
               (= content-length (inc (- end start))))))))

(defn- cancelled-error? [e]
  (or (= :download-cancelled (:type (ex-data e)))
      (control/cancel-requested?)))

(defn- interrupt-error? [e]
  "True for thread interrupts. Socket timeouts are IO failures (retry/resume),
  even though SocketTimeoutException extends InterruptedIOException."
  (loop [x e]
    (cond
      (nil? x) false
      (instance? InterruptedException x) true
      (instance? SocketTimeoutException x) false
      (instance? InterruptedIOException x) true
      :else (recur (.getCause x)))))

(defn- retryable-stream-error? [e]
  (and (not (cancelled-error? e))
       (not (interrupt-error? e))
       (loop [x e]
         (cond
           (nil? x) false
           (instance? IOException x) true
           :else (recur (.getCause x))))))

(defn- close-stream-body! [response]
  (when (instance? InputStream (:body response))
    (try
      (.close ^InputStream (:body response))
      (catch Exception _))))

(defn stream-mod-conn-opts
  "ROA `:mod-conn-opts` for a data-stream GET. Merges `extra-headers` (Range)."
  [extra-headers]
  (fn [opts]
    (cond-> (assoc opts :as :stream)
      (seq extra-headers)
      (update :headers merge extra-headers))))

(defn- roa-data-stream
  [resource extra-headers]
  (-> resource
      (roa/relation :data-stream)
      (roa/get {} :mod-conn-opts (stream-mod-conn-opts extra-headers))))

(defn- copy-counting!
  "Copy `in` to `out`. Returns `{:copied n :truncated? bool :error ex}`.
  Cancel and interrupt are rethrown. Read errors and a short Content-Length
  body keep the bytes already written. Progress is absolute file bytes."
  [^InputStream in ^OutputStream out expected-this-copy file-total on-progress start-n]
  (let [buf (byte-array 8192)
        last-report (atom {:t 0 :pct -1})
        report! (fn [n]
                  (when (and on-progress file-total (pos? file-total))
                    (let [now (System/currentTimeMillis)
                          file-pct (int (* 100 (/ (double n) file-total)))
                          prev @last-report]
                      (when (or (>= (- now (:t prev)) 250)
                                (>= (- file-pct (:pct prev)) 5)
                                (>= n file-total))
                        (reset! last-report {:t now :pct file-pct})
                        (on-progress n file-total)))))]
    (loop [copied 0]
      (ensure-not-cancelled!)
      (let [r (try
                (.read in buf)
                (catch Exception e
                  (if (retryable-stream-error? e)
                    {:error e}
                    (throw e))))]
        (cond
          (map? r)
          {:copied copied :truncated? true :error (:error r)}

          (neg? r)
          (let [n (+ start-n copied)
                short? (and expected-this-copy (< copied expected-this-copy))]
            (when on-progress
              (on-progress n file-total))
            {:copied copied :truncated? (boolean short?) :error nil})

          :else
          (do
            (.write out buf 0 r)
            (let [copied' (+ copied r)]
              (report! (+ start-n copied'))
              (recur copied'))))))))

(defn file-overall-progress
  "Map file byte fraction into MediaEntry overall progress 0.15 to 0.80."
  [file-frac]
  (+ 0.15 (* 0.65 (max 0.0 (min 1.0 file-frac)))))

(defn- open-file-out [path append?]
  (if append?
    (FileOutputStream. (io/file path) true)
    (io/output-stream (io/file path))))

(defn- file-byte-count [path]
  (let [f (io/file path)]
    (if (.isFile f) (.length f) 0)))

(defn- content-range-body-length
  "Byte count of this response body from Content-Range start-end, when present."
  [response]
  (when-let [{:keys [start end]} (parse-content-range response)]
    (when (and (number? start) (number? end) (>= end start))
      (inc (- end start)))))

(defn- stream-copy-lengths
  "Expected bytes in this response body and the whole-file total.
  `known-total` is carried across resume attempts so a 206 with an unknown
  Content-Range total (e.g. `bytes 10-19/*`) cannot shrink the expected size
  and silently accept an incomplete file. A full rewrite may replace it when
  the response advertises a new length; otherwise the known total is kept.
  When Content-Length is absent, Content-Range endpoints still define this
  response's expected byte count."
  [response written rewrite? known-total]
  (let [cl (header-content-length response)
        range-body (content-range-body-length response)
        ;; A 206 body is exactly its Content-Range span.
        this-copy (if (= 206 (:status response))
                    (or range-body cl)
                    (or cl range-body))
        range-total (header-content-range-total response)
        from-response (or range-total
                          (when (and cl rewrite?) cl)
                          (when (and this-copy (not rewrite?) (pos? written))
                            (+ written this-copy))
                          cl
                          (when rewrite? this-copy))
        ;; A 206 with an unknown Content-Range total and no earlier known
        ;; total cannot confirm that the file is complete.
        unconfirmed? (and (= 206 (:status response))
                          (nil? range-total)
                          (nil? known-total))
        file-total (cond
                     unconfirmed? nil
                     rewrite? (or from-response known-total)
                     :else (or known-total from-response))]
    {:this-copy this-copy :file-total file-total :unconfirmed? unconfirmed?}))

(defn- backoff-before-resume! [attempt]
  (ensure-not-cancelled!)
  (try
    (Thread/sleep (* stream-resume-backoff-ms (max 1 attempt)))
    (catch InterruptedException e
      (.interrupt (Thread/currentThread))
      (throw e)))
  (ensure-not-cancelled!))

(defn- exception-response
  "HTTP response carried by a client exception (api-v2 `:status`/`:headers`,
  or a clj-http style `:object`), or nil."
  [e]
  (let [d (ex-data e)
        r (if (map? (:object d)) (:object d) d)]
    (when (and (integer? (:status r)) (map? (:headers r)))
      r)))

(defn- range-not-satisfiable-complete?
  "True for `416 Content-Range: bytes */total` where total equals `written`."
  [response written]
  (and (= 416 (:status response))
       (= written (unsatisfied-range-total response))))

(defn- conflicting-total?
  "True when the response advertises an explicit Content-Range total that
  differs from the total already known for this file (the resource changed)."
  [response known-total]
  (let [range-total (header-content-range-total response)]
    (boolean (and known-total range-total (not= known-total range-total)))))

(defn- resume-stream-response!
  "GET the remainder with Range. Retries failed resume requests without
  recopying a closed body. Returns `{:response :attempt :rewrite?}`, or
  `{:complete? true :request-id id}` when the server answers `416 bytes */written`
  (`id` is the perf-log entry of that response).
  A 206 is appended only when Content-Range starts at `written` and does not
  contradict `known-total`; otherwise the body is closed and a full rewrite
  is attempted."
  [refetch! path written attempt known-total]
  (loop [attempt attempt]
    (when (>= attempt stream-resume-retries)
      (throw (ex-info "data-stream resume retries exhausted"
                      {:path path :written written :attempts attempt})))
    (backoff-before-resume! (inc attempt))
    (perf-log/forget-last-request-id!)
    (let [next (try
                 (refetch! {"Range" (str "bytes=" written "-")})
                 (catch Exception e
                   (cond
                     (or (cancelled-error? e) (interrupt-error? e))
                     (throw e)

                     (range-not-satisfiable-complete? (exception-response e) written)
                     (exception-response e)

                     :else
                     (do (logging/warn "data-stream resume request failed"
                                       {:path path :attempt (inc attempt)
                                        :error (.getMessage e)})
                         nil))))]
      (if-not next
        (recur (inc attempt))
        (let [next-status (:status next)
              request-id (perf-log/last-request-id)]
          (cond
            (range-not-satisfiable-complete? next written)
            (do (close-stream-body! next)
                {:complete? true :request-id request-id})

            (and (= 206 next-status)
                 (content-range-matches-written? next written)
                 (not (conflicting-total? next known-total)))
            {:response next :attempt (inc attempt) :rewrite? false}

            (= 206 next-status)
            (do
              (close-stream-body! next)
              (logging/warn "data-stream resume Content-Range incompatible; rewriting"
                            {:path path :written written :known-total known-total
                             :content-range (header-ci (:headers next) "content-range")
                             :attempt (inc attempt)})
              (let [full (try
                           (refetch! nil)
                           (catch Exception e
                             (if (or (cancelled-error? e) (interrupt-error? e))
                               (throw e)
                               (do (logging/warn "data-stream rewrite request failed"
                                                 {:path path :attempt (inc attempt)
                                                  :error (.getMessage e)})
                                   nil))))]
                (cond
                  (and full (= 200 (:status full)))
                  {:response full :attempt (inc attempt) :rewrite? true}

                  full
                  (do (close-stream-body! full)
                      (recur (inc attempt)))

                  :else
                  (recur (inc attempt)))))

            (= 200 next-status)
            {:response next :attempt (inc attempt) :rewrite? true}

            :else
            (do
              (close-stream-body! next)
              (logging/warn "data-stream resume returned unexpected status"
                            {:path path :status next-status :written written
                             :attempt (inc attempt)})
              (recur (inc attempt)))))))))

(defn save-http-stream!
  "Write an HTTP response body (`:as :stream`) to `path`.
  `on-progress` receives [bytes-read total] when the file length is known.
  Truncated bodies are kept and resumed with `Range: bytes=<written>-`.
  `refetch!` is `(fn [extra-headers] response)` and must be supplied to resume."
  ([response path on-progress]
   (save-http-stream! response path on-progress nil))
  ([response path on-progress refetch!]
   (io/make-parents path)
   (loop [response response
          written 0
          attempt 0
          rewrite? true
          known-total nil]
     (try
       (ensure-not-cancelled!)
       (catch Exception e
         (close-stream-body! response)
         (throw e)))
     (when (and rewrite?
                (= 206 (:status response))
                (not (content-range-matches-written? response 0)))
       ;; Bytes are about to be written at offset zero: a 206 for any other
       ;; start would corrupt the file and every later resume offset.
       (close-stream-body! response)
       (throw (ex-info "data-stream 206 does not cover the file from byte zero"
                       {:path path
                        :content-range (header-ci (:headers response) "content-range")})))
     (let [status (:status response)
           append? (and (not rewrite?)
                        (= 206 status)
                        (pos? written)
                        (content-range-matches-written? response written))
           ;; Pass the real `rewrite?` flag (not `not append?`): a zero-offset
           ;; 206 with an unknown total must keep `known-total`, not replace it.
           {:keys [this-copy file-total unconfirmed?]}
           (stream-copy-lengths response written rewrite? known-total)
           known-total' (or file-total known-total)
           start-n (if append? written 0)
           ;; Input close errors (e.g. after a read timeout/reset) must not
           ;; discard the retryable result; destination errors still propagate.
           result (try
                    (with-open [out (open-file-out path append?)]
                      (let [copied (copy-counting! (:body response) out this-copy
                                                   file-total on-progress start-n)]
                        (.flush out)
                        copied))
                    (finally
                      (close-stream-body! response)))
           written' (file-byte-count path)
           _ (when (or (and this-copy (:copied result) (> (:copied result) this-copy))
                       (and file-total (> written' file-total)))
               (.delete (io/file path))
               (throw (ex-info "data-stream body exceeds advertised length"
                               {:path path :written written' :total file-total
                                :copied (:copied result) :expected this-copy})))
           truncated? (or (:truncated? result)
                          unconfirmed?
                          (and file-total (< written' file-total)))]
       (cond
         (not truncated?)
         (do
           (when on-progress
             (on-progress written' (or file-total written')))
           written')

         (nil? refetch!)
         (throw (or (:error result)
                    (ex-info "data-stream body ended before Content-Length"
                             {:path path :written written' :total file-total})))

         (>= attempt stream-resume-retries)
         (throw (or (:error result)
                    (ex-info "data-stream resume retries exhausted"
                             {:path path :written written' :total file-total
                              :attempts attempt})))

         :else
         (do
           (logging/warn "truncated data-stream; resuming with Range"
                         {:path path :written written' :total file-total
                          :attempt (inc attempt) :error (some-> (:error result) .getMessage)})
           (let [resumed (resume-stream-response! refetch! path written' attempt known-total')]
             (cond
               (and (:complete? resumed)
                    (or (nil? known-total') (= known-total' written')))
               (do
                 (perf-log/mark-verified-eof! (:request-id resumed) written')
                 (when on-progress
                   (on-progress written' written'))
                 written')

               (:complete? resumed)
               (throw (ex-info "data-stream 416 total contradicts the known length"
                               {:path path :written written' :total known-total'}))

               :else
               (recur (:response resumed)
                      (if (:rewrite? resumed) 0 written')
                      (:attempt resumed)
                      (:rewrite? resumed)
                      ;; Keep known-total across rewrite; stream-copy-lengths
                      ;; replaces it only when the new response advertises length.
                      known-total')))))))))

;### DL Previews ##############################################################

(defn download-previews [target-dir media-file item-id media-file-id]
  (let [item-id (str item-id)
        previews-dir (str target-dir File/separator "previews")
        preview-rels (doall (-> media-file roa/coll-seq))
        preview-n (count preview-rels)]
    (if (zero? preview-n)
      (progress/set-item-progress! item-id 0.95
                                   {:progress-label "preview"
                                    :file-progress 1.0})
      (doseq [[idx preview-rel] (map-indexed vector preview-rels)]
        (ensure-not-cancelled!)
        (let [preview (roa/get preview-rel {})
              preview-id (-> preview roa/data :id)
              preview-path (str previews-dir File/separator
                                (utils/safe-export-filename
                                 (-> preview roa/data :filename)
                                 preview-id))
              preview-response (roa-data-stream preview nil)
              overall (+ 0.80 (* 0.15 (/ (inc idx) preview-n)))]
          (swap! state/db
                 (fn [db params]
                   (deep-merge db params))
                 {:download
                  {:items
                   {item-id
                    {:media-files
                     {media-file-id
                      {:previews
                       {preview-id
                        {:path preview-path}}}}}}}})
          (save-http-stream! preview-response preview-path nil
                             (fn [headers]
                               (roa-data-stream preview headers)))
          (progress/set-item-progress! item-id overall
                                       {:progress-label "preview"
                                        :file-progress 1.0}))))))
;### DL Media-Files ###########################################################

(defn download-media-file [target-dir media-file item-id]
  (ensure-not-cancelled!)
  (let [item-id (str item-id)
        media-file-id (-> media-file roa/data :id)
        response (roa-data-stream media-file nil)
        content-length (or (header-content-length response)
                           (header-content-range-total response))
        file-name (utils/safe-export-filename
                   (-> media-file roa/data :filename)
                   media-file-id)
        file-path (str target-dir File/separator file-name)]
    (swap! state/db
           (fn [db params]
             (deep-merge db params))
           {:download
            {:items
             {item-id
              {:media-files
               {media-file-id
                {:path file-path}}}}}})
    (progress/set-item-progress! item-id 0.15
                                 {:progress-label "file"
                                  :file-progress 0.0})
    (save-http-stream!
     response file-path
     (when content-length
       (fn [read total]
         (when (and total (pos? total))
           (let [frac (/ (double read) total)]
             (progress/set-item-progress!
              item-id (file-overall-progress frac)
              {:progress-label "file"
               :file-progress (double frac)})))))
     (fn [headers]
       (roa-data-stream media-file headers)))
    (progress/set-item-progress! item-id 0.80
                                 {:progress-label "file"
                                  :file-progress 1.0})
    (download-previews target-dir media-file item-id media-file-id)))

(defn download-media-files [target-dir media-entry]
  (catcher/with-logging {}
    (let [item-id (api/scoped-item-id (-> media-entry roa/data :id))
          media-files-dir (str target-dir File/separator "media-files")]
      (doseq [media-file [(-> media-entry (roa/relation :media-file) (roa/get {}))]]
        (let [media-file-data (roa/data media-file)
              media-file-dir (str media-files-dir File/separator (:id media-file-data))
              media-file-data-path (str media-file-dir File/separator "data.json")]
          (io/make-parents media-file-data-path)
          (spit media-file-data-path
                (cheshire/generate-string media-file-data {:pretty true}))
          (download-media-file media-file-dir media-file item-id))))))

;### Debug ####################################################################
;(logging-config/set-logger! :level :debug)
;(logging-config/set-logger! :level :info)
;(debug/debug-ns 'ring.middleware.resource)
;(debug/debug-ns *ns*)
;(debug/debug-ns 'json-roa.client.core)
;(debug/debug-ns 'uritemplate-clj.core)
