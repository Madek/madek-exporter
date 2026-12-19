(ns madek.exporter.export.files-stream-test
  "Unit tests for data-stream resume / Content-Range / socket-timeout handling."
  (:require
   [clojure.java.io :as io]
   [clojure.test :refer [deftest is testing]]
   [madek.exporter.api-v2 :as api-v2]
   [madek.exporter.export.files :as files]
   [madek.exporter.perf-log :as perf-log]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.state :as state])
  (:import
   [java.io ByteArrayInputStream IOException OutputStream]
   [java.net SocketTimeoutException]))

(def ^:private payload
  (byte-array (map byte (range 27))))

(defn- tmp-path []
  (str (System/getProperty "java.io.tmpdir")
       "/madek-files-stream-"
       (System/nanoTime)
       ".bin"))

(defn- stream-response
  [status body-bytes headers]
  {:status status
   :headers headers
   :body (ByteArrayInputStream. body-bytes)})

(deftest incompatible-content-range-does-not-append-duplicate-prefix
  (testing "206 with Content-Range starting at 0 while 10 bytes exist rewrites cleanly"
    (let [path (tmp-path)
          written-prefix (byte-array (take 10 payload))
          bad-full payload
          good-full payload
          calls (atom [])
          first (stream-response
                 200
                 written-prefix
                 {"content-length" (str (alength payload))})
          ;; Server wrongly returns bytes 0-26 while client asked for bytes=10-
          bad-206 (stream-response
                   206
                   bad-full
                   {"content-range" (str "bytes 0-" (dec (alength payload))
                                         "/" (alength payload))
                    "content-length" (str (alength payload))})
          rewrite-200 (stream-response
                       200
                       good-full
                       {"content-length" (str (alength good-full))})
          refetch! (fn [headers]
                     (swap! calls conj headers)
                     (if (get headers "Range")
                       bad-206
                       rewrite-200))]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path)))))
            "file must not contain a duplicated prefix")
        (is (some nil? @calls)
            "incompatible 206 should trigger a full rewrite refetch")
        (finally
          (.delete (io/file path)))))))

(deftest matching-content-range-appends-remainder
  (let [path (tmp-path)
        first-bytes (byte-array (take 10 payload))
        rest-bytes (byte-array (drop 10 payload))
        first (stream-response
               200
               first-bytes
               {"content-length" (str (alength payload))})
        resume (stream-response
                206
                rest-bytes
                {"content-range" (str "bytes 10-" (dec (alength payload))
                                      "/" (alength payload))
                 "content-length" (str (alength rest-bytes))})
        refetch! (fn [_] resume)]
    (try
      (reset! state/db {:download {:cancel-requested false
                                   :download-generation 1}})
      (is (= (alength payload)
             (files/save-http-stream! first path nil refetch!)))
      (is (= (seq payload)
             (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
      (finally
        (.delete (io/file path))))))

(deftest unknown-content-range-total-keeps-known-length
  (testing "206 with bytes N-M/* must not shrink the known total and accept a short file"
    (let [path (tmp-path)
          first-bytes (byte-array (take 10 payload))
          mid-bytes (byte-array (take 10 (drop 10 payload)))
          rest-bytes (byte-array (drop 20 payload))
          calls (atom 0)
          first (stream-response
                 200
                 first-bytes
                 {"content-length" (str (alength payload))})
          mid (stream-response
               206
               mid-bytes
               {"content-range" "bytes 10-19/*"
                "content-length" "10"})
          final (stream-response
                 206
                 rest-bytes
                 {"content-range" (str "bytes 20-" (dec (alength payload))
                                       "/" (alength payload))
                  "content-length" (str (alength rest-bytes))})
          refetch! (fn [_]
                     (let [n (swap! calls inc)]
                       (if (= n 1) mid final)))]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path)))))
            "must keep resuming until the original Content-Length is met")
        (is (>= @calls 2) "partial /* resume should trigger another Range request")
        (finally
          (.delete (io/file path)))))))

(deftest chunked-206-without-content-length-uses-range-body-length
  (testing "206 bytes 10-26/* ending early must resume again when CL is absent"
    (let [path (tmp-path)
          first-bytes (byte-array (take 10 payload))
          short-mid (byte-array (take 9 (drop 10 payload)))
          rest-bytes (byte-array (drop 19 payload))
          calls (atom 0)
          first (stream-response
                 200
                 first-bytes
                 {"content-length" (str (alength payload))})
          mid (stream-response
               206
               short-mid
               {"content-range" "bytes 10-26/*"})
          final (stream-response
                 206
                 rest-bytes
                 {"content-range" (str "bytes 19-" (dec (alength payload))
                                       "/" (alength payload))
                  "content-length" (str (alength rest-bytes))})
          refetch! (fn [_]
                     (let [n (swap! calls inc)]
                       (if (= n 1) mid final)))]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
        (is (>= @calls 2))
        (finally
          (.delete (io/file path)))))))

(deftest rewrite-without-length-keeps-known-total
  (testing "chunked 200 rewrite with no CL must not accept a short file as complete"
    (let [path (tmp-path)
          first-bytes (byte-array (take 10 payload))
          short-rewrite (byte-array (take 10 payload))
          calls (atom 0)
          first (stream-response
                 200
                 first-bytes
                 {"content-length" (str (alength payload))})
          bad-206 (stream-response
                   206
                   payload
                   {"content-range" (str "bytes 0-" (dec (alength payload))
                                         "/" (alength payload))
                    "content-length" (str (alength payload))})
          short-200 (stream-response 200 short-rewrite {})
          full-200 (stream-response
                    200
                    payload
                    {"content-length" (str (alength payload))})
          refetch! (fn [headers]
                     (let [n (swap! calls inc)]
                       (if (get headers "Range")
                         bad-206
                         (if (<= n 2) short-200 full-200))))]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
        (finally
          (.delete (io/file path)))))))

(deftest zero-offset-partial-206-keeps-known-total
  (testing "Range bytes=0- then 206 bytes 0-9/* must not replace known total with 10"
    (let [path (tmp-path)
          empty (byte-array 0)
          mid-bytes (byte-array (take 10 payload))
          rest-bytes (byte-array (drop 10 payload))
          calls (atom 0)
          first (stream-response
                 200
                 empty
                 {"content-length" (str (alength payload))})
          mid (stream-response
               206
               mid-bytes
               {"content-range" "bytes 0-9/*"
                "content-length" "10"})
          final (stream-response
                 206
                 rest-bytes
                 {"content-range" (str "bytes 10-" (dec (alength payload))
                                       "/" (alength payload))
                  "content-length" (str (alength rest-bytes))})
          refetch! (fn [_]
                     (let [n (swap! calls inc)]
                       (if (= n 1) mid final)))]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path)))))
            "zero-offset partial 206 must not accept a 10-byte file as complete")
        (is (>= @calls 2))
        (finally
          (.delete (io/file path)))))))

(deftest socket-timeout-mid-stream-resumes
  (testing "SocketTimeoutException is retryable, not treated as cancel"
    (let [path (tmp-path)
          first-bytes (byte-array (take 10 payload))
          rest-bytes (byte-array (drop 10 payload))
          pos (atom 0)
          failed (atom false)
          first {:status 200
                 :headers {"content-length" (str (alength payload))}
                 :body (proxy [java.io.InputStream] []
                         (read
                           ([]
                            (let [buf (byte-array 1)
                                  n (.read this buf 0 1)]
                              (if (neg? n) -1 (bit-and 0xff (aget buf 0)))))
                           ([^bytes buf]
                            (.read this buf 0 (alength buf)))
                           ([^bytes buf off len]
                            (cond
                              @failed
                              (throw (SocketTimeoutException. "read timed out"))

                              (>= @pos (alength first-bytes))
                              (do
                                (reset! failed true)
                                (throw (SocketTimeoutException. "read timed out")))

                              :else
                              (let [n (min len (- (alength first-bytes) @pos))]
                                (System/arraycopy first-bytes @pos buf off n)
                                (swap! pos + n)
                                n)))))}
          resume (stream-response
                  206
                  rest-bytes
                  {"content-range" (str "bytes 10-" (dec (alength payload))
                                        "/" (alength payload))
                   "content-length" (str (alength rest-bytes))})
          refetch! (fn [_] resume)]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
        (finally
          (.delete (io/file path)))))))

(deftest destination-errors-are-not-retried
  (doseq [stage [:open :write :flush :close]]
    (testing (name stage)
      (let [path (tmp-path)
            calls (atom 0)
            closed? (atom false)
            error (IOException. (str "destination " (name stage)))
            response {:status 200
                      :headers {"content-length" (str (alength payload))}
                      :body (proxy [ByteArrayInputStream] [payload]
                              (close [] (reset! closed? true)))}
            out (proxy [OutputStream] []
                  (write
                    ([b] (when (= stage :write) (throw error)))
                    ([b off len] (when (= stage :write) (throw error))))
                  (flush [] (when (= stage :flush) (throw error)))
                  (close [] (when (= stage :close) (throw error))))]
        (try
          (reset! state/db {:download {:cancel-requested false
                                       :download-generation 1}})
          (with-redefs-fn {(ns-resolve 'madek.exporter.export.files 'open-file-out)
                           (fn [_ _]
                             (if (= stage :open) (throw error) out))}
            #(is (identical? error
                             (try
                               (files/save-http-stream!
                                response path nil (fn [_] (swap! calls inc)))
                               nil
                               (catch IOException e e)))))
          (is (zero? @calls))
          (is @closed?)
          (finally
            (.delete (io/file path))))))))

(deftest input-close-error-after-read-failure-still-resumes
  (testing "a body whose read and close both throw keeps saved bytes and resumes"
    (let [path (tmp-path)
          first-bytes (byte-array (take 10 payload))
          rest-bytes (byte-array (drop 10 payload))
          pos (atom 0)
          first {:status 200
                 :headers {"content-length" (str (alength payload))}
                 :body (proxy [java.io.InputStream] []
                         (read
                           ([] -1)
                           ([^bytes buf] (.read this buf 0 (alength buf)))
                           ([^bytes buf off len]
                            (if (>= @pos (alength first-bytes))
                              (throw (SocketTimeoutException. "read timed out"))
                              (let [n (min len (- (alength first-bytes) @pos))]
                                (System/arraycopy first-bytes @pos buf off n)
                                (swap! pos + n)
                                n))))
                         (close []
                           (throw (IOException. "connection reset on close"))))}
          resume (stream-response
                  206
                  rest-bytes
                  {"content-range" (str "bytes 10-" (dec (alength payload))
                                        "/" (alength payload))
                   "content-length" (str (alength rest-bytes))})
          refetch! (fn [_] resume)]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
        (finally
          (.delete (io/file path)))))))

(deftest oversized-resumed-body-is-rejected
  (let [path (tmp-path)
        first-bytes (byte-array (take 10 payload))
        first (stream-response 200 first-bytes
                               {"content-length" (str (alength payload))})
        oversized (stream-response
                   206
                   (byte-array (range 20))
                   {"content-range" (str "bytes 10-" (dec (alength payload))
                                         "/" (alength payload))})]
    (try
      (reset! state/db {:download {:cancel-requested false
                                   :download-generation 1}})
      (is (thrown-with-msg?
           clojure.lang.ExceptionInfo #"exceeds advertised length"
           (files/save-http-stream! first path nil (fn [_] oversized))))
      (finally
        (.delete (io/file path))))))

(deftest oversized-resumed-body-is-rejected-even-when-read-fails
  (let [path (tmp-path)
        first (stream-response 200 (byte-array (take 10 payload))
                               {"content-length" (str (alength payload))})
        pos (atom 0)
        oversized {:status 206
                   :headers {"content-range" (str "bytes 10-19/" (alength payload))}
                   :body (proxy [java.io.InputStream] []
                           (read
                             ([] -1)
                             ([^bytes buf] (.read this buf 0 (alength buf)))
                             ([^bytes buf off len]
                              (if (>= @pos 12)
                                (throw (SocketTimeoutException. "read timed out"))
                                (let [n (min len (- 12 @pos))]
                                  (swap! pos + n)
                                  n)))))}]
    (try
      (reset! state/db {:download {:cancel-requested false
                                   :download-generation 1}})
      (is (thrown-with-msg?
           clojure.lang.ExceptionInfo #"exceeds advertised length"
           (files/save-http-stream! first path nil (fn [_] oversized))))
      (finally
        (.delete (io/file path))))))

(deftest unknown-total-206-without-earlier-length-is-not-complete
  (testing "no initial length + 206 bytes 10-19/* must resume until a total confirms"
    (let [path (tmp-path)
          first-bytes (byte-array (take 10 payload))
          pos (atom 0)
          first {:status 200
                 :headers {}
                 :body (proxy [java.io.InputStream] []
                         (read
                           ([] -1)
                           ([^bytes buf] (.read this buf 0 (alength buf)))
                           ([^bytes buf off len]
                            (if (>= @pos (alength first-bytes))
                              (throw (SocketTimeoutException. "read timed out"))
                              (let [n (min len (- (alength first-bytes) @pos))]
                                (System/arraycopy first-bytes @pos buf off n)
                                (swap! pos + n)
                                n)))))}
          mid (stream-response 206 (byte-array (take 10 (drop 10 payload)))
                               {"content-range" "bytes 10-19/*"})
          final (stream-response 206 (byte-array (drop 20 payload))
                                 {"content-range" (str "bytes 20-" (dec (alength payload))
                                                       "/" (alength payload))})
          calls (atom 0)
          refetch! (fn [_] (if (= 1 (swap! calls inc)) mid final))]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= (alength payload)
               (files/save-http-stream! first path nil refetch!)))
        (is (= 2 @calls))
        (is (= (seq payload)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
        (finally
          (.delete (io/file path)))))))

(defn- no-length-first-response [first-bytes]
  (let [pos (atom 0)]
    {:status 200
     :headers {}
     :body (proxy [java.io.InputStream] []
             (read
               ([] -1)
               ([^bytes buf] (.read this buf 0 (alength buf)))
               ([^bytes buf off len]
                (if (>= @pos (alength first-bytes))
                  (throw (SocketTimeoutException. "read timed out"))
                  (let [n (min len (- (alength first-bytes) @pos))]
                    (System/arraycopy first-bytes @pos buf off n)
                    (swap! pos + n)
                    n)))))}))

(deftest range-not-satisfiable-with-matching-total-completes
  (doseq [style [:returned :thrown-api-v2 :thrown-clj-http]]
    (testing (name style)
      (let [path (tmp-path)
            n (alength payload)
            first (no-length-first-response (byte-array (take 10 payload)))
            mid (stream-response 206 (byte-array (drop 10 payload))
                                 {"content-range" (str "bytes 10-" (dec n) "/*")})
            r416-headers {"content-range" (str "bytes */" n)}
            calls (atom 0)
            logged (perf-log/wrap-perf
                    (fn [_]
                      (case style
                        :returned {:status 416 :headers r416-headers
                                   :body (ByteArrayInputStream. (byte-array 0))}
                        :thrown-api-v2 (throw (ex-info "416" {:status 416
                                                              :headers r416-headers}))
                        :thrown-clj-http (throw (ex-info "416"
                                                         {:object {:status 416
                                                                   :headers r416-headers}})))))
            refetch! (fn [_]
                       (case (swap! calls inc)
                         1 mid
                         2 (logged {:method :get :url "http://madek.test/api-v2/data-stream"})))]
        (try
          (perf-log/clear!)
          (reset! state/db {:download {:cancel-requested false
                                       :download-generation 1}})
          (is (= n (files/save-http-stream! first path nil refetch!)))
          (is (= 2 @calls))
          (is (= [true] (mapv :verified-eof (perf-log/entries)))
              "the accepted 416 is flagged as verified EOF")
          (is (= (seq payload)
                 (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
          (finally
            (.delete (io/file path))))))))

(deftest conflicting-explicit-total-restarts-from-zero
  (testing "206 bytes 10-26/30 after a 27-byte advertisement is not accepted as complete"
    (let [path (tmp-path)
          changed (byte-array (map byte (range 30)))
          first (stream-response 200 (byte-array (take 10 payload))
                                 {"content-length" "27"})
          resume (stream-response 206 (byte-array (drop 10 payload))
                                  {"content-range" "bytes 10-26/30"
                                   "content-length" "17"})
          full (stream-response 200 changed {"content-length" "30"})
          refetch! (fn [headers] (if (get headers "Range") resume full))]
      (try
        (reset! state/db {:download {:cancel-requested false
                                     :download-generation 1}})
        (is (= 30 (files/save-http-stream! first path nil refetch!)))
        (is (= (seq changed)
               (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
        (finally
          (.delete (io/file path)))))))

(defn- log-416! [url content-range]
  (let [logged (perf-log/wrap-perf
                (fn [_] {:status 416 :headers {"Content-Range" content-range}}))]
    (logged {:method :get :url url})
    (perf-log/last-request-id)))

(deftest verified-eof-marks-only-the-matching-request
  (perf-log/clear!)
  (let [other (log-416! "http://madek.test/api/a" "bytes */27")
        mine (log-416! "http://madek.test/api/b" "bytes */27")]
    (perf-log/mark-verified-eof! mine 26)
    (is (empty? (filter :verified-eof (perf-log/entries))) "total must match")
    (perf-log/mark-verified-eof! nil 27)
    (is (empty? (filter :verified-eof (perf-log/entries))) "no request id, no flag")
    (perf-log/mark-verified-eof! mine 27)
    (is (= {other nil mine true}
           (into {} (map (juxt :id :verified-eof)) (perf-log/entries)))
        "an earlier unrelated 416 with the same total stays unflagged"))
  (perf-log/clear!))

(deftest verified-eof-tolerates-content-range-case-and-spacing
  (doseq [raw ["Bytes */27" "bytes  */27" "  BYTES\t*/27  "]]
    (perf-log/clear!)
    (let [id (log-416! "http://madek.test/api/a" raw)]
      (perf-log/mark-verified-eof! id 27)
      (is (true? (:verified-eof (first (perf-log/entries)))) raw)))
  (perf-log/clear!))

(deftest accepted-416-flags-its-own-entry-among-parallel-requests
  (perf-log/clear!)
  (let [n (alength payload)
        path (tmp-path)
        unrelated (log-416! "http://madek.test/api/other" (str "bytes */" n))
        first (no-length-first-response (byte-array (take 10 payload)))
        mid (stream-response 206 (byte-array (drop 10 payload))
                             {"content-range" (str "bytes 10-" (dec n) "/*")})
        logged (perf-log/wrap-perf
                (fn [_] {:status 416 :headers {"content-range" (str "Bytes  */" n)}
                         :body (ByteArrayInputStream. (byte-array 0))}))
        calls (atom 0)
        refetch! (fn [_]
                   (case (swap! calls inc)
                     1 mid
                     2 (logged {:method :get :url "http://madek.test/api/mine"})))]
    (try
      (reset! state/db {:download {:cancel-requested false :download-generation 1}})
      (is (= n (files/save-http-stream! first path nil refetch!)))
      (let [flags (into {} (map (juxt :url :verified-eof)) (perf-log/entries))]
        (is (nil? (get flags "http://madek.test/api/other")))
        (is (true? (get flags "http://madek.test/api/mine")))
        (is (not= unrelated (:id (last (perf-log/entries))))))
      (finally
        (.delete (io/file path))
        (perf-log/clear!)))))

(deftest malformed-206-ranges-rewrite-instead-of-appending
  (doseq [[label range-header] [["reversed range" "bytes 10-9/27"]
                                ["end beyond total" "bytes 10-30/27"]]]
    (testing label
      (let [path (tmp-path)
            n (alength payload)
            first (stream-response 200 (byte-array (take 10 payload))
                                   {"content-length" (str n)})
            bad-206 (stream-response 206 (byte-array (drop 10 payload))
                                     {"content-range" range-header
                                      "content-length" (str (- n 10))})
            full (stream-response 200 payload {"content-length" (str n)})
            calls (atom [])
            refetch! (fn [headers]
                       (swap! calls conj headers)
                       (if (get headers "Range") bad-206 full))]
        (try
          (reset! state/db {:download {:cancel-requested false
                                       :download-generation 1}})
          (is (= n (files/save-http-stream! first path nil refetch!)))
          (is (some nil? @calls) "malformed 206 triggers a full rewrite")
          (is (= (seq payload)
                 (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
          (finally
            (.delete (io/file path))))))))

(deftest ordinary-range-416-is-not-accepted-as-eof
  (let [path (tmp-path)
        first (stream-response 200 (byte-array (take 10 payload))
                               {"content-length" "27"})
        refetch! (fn [_] {:status 416 :headers {"content-range" "bytes 0-9/10"}
                          :body (ByteArrayInputStream. (byte-array 0))})]
    (try
      (reset! state/db {:download {:cancel-requested false
                                   :download-generation 1}})
      (is (thrown-with-msg? clojure.lang.ExceptionInfo #"retries exhausted"
                            (files/save-http-stream! first path nil refetch!))
          "bytes 0-9/10 is not `bytes */N`, so 10 saved bytes must not count as complete")
      (finally
        (.delete (io/file path))))))

(deftest initial-206-must-start-at-byte-zero
  (let [path (tmp-path)
        closed? (atom false)
        body (proxy [ByteArrayInputStream] [(byte-array (drop 10 payload))]
               (close [] (reset! closed? true)))
        response {:status 206
                  :headers {"content-range" "bytes 10-26/27"
                            "content-length" "17"}
                  :body body}]
    (try
      (reset! state/db {:download {:cancel-requested false
                                   :download-generation 1}})
      (is (thrown-with-msg? clojure.lang.ExceptionInfo #"does not cover the file from byte zero"
                            (files/save-http-stream! response path nil (fn [_] nil))))
      (is @closed? "the rejected body is closed")
      (is (not (.exists (io/file path))) "nothing is written at offset zero")
      (finally
        (.delete (io/file path))))))

(deftest content-length-must-match-the-206-range-length
  (let [path (tmp-path)
        n (alength payload)
        first (stream-response 200 (byte-array (take 10 payload))
                               {"content-length" (str n)})
        ;; bytes 10-19 is 10 bytes, but the server advertises and sends 17.
        oversized (stream-response 206 (byte-array (drop 10 payload))
                                   {"content-range" (str "bytes 10-19/" n)
                                    "content-length" (str (- n 10))})
        full (stream-response 200 payload {"content-length" (str n)})
        calls (atom [])
        refetch! (fn [headers]
                   (swap! calls conj headers)
                   (if (get headers "Range") oversized full))]
    (try
      (reset! state/db {:download {:cancel-requested false
                                   :download-generation 1}})
      (is (= n (files/save-http-stream! first path nil refetch!)))
      (is (some nil? @calls) "disagreeing headers trigger a full rewrite")
      (is (= (seq payload)
             (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
      (finally
        (.delete (io/file path))))))

(deftest get-stream-keeps-416-metadata-when-closing-the-body-fails
  (let [body (proxy [ByteArrayInputStream] [(byte-array 0)]
               (close [] (throw (IOException. "close failed"))))]
    (with-redefs [request-log/http-get
                  (fn [_ _] {:status 416
                             :headers {"content-range" "bytes */27"}
                             :body body})]
      (let [e (try (api-v2/get-stream! "http://madek.test/api-v2" "/x" {} {"Range" "bytes=27-"})
                   nil
                   (catch clojure.lang.ExceptionInfo e e))]
        (is (some? e))
        (is (= 416 (:status (ex-data e))))
        (is (= {"content-range" "bytes */27"} (:headers (ex-data e))))))))

(deftest malformed-content-range-with-trailing-garbage-is-rejected
  (let [path (tmp-path)
        n (alength payload)
        first (stream-response 200 (byte-array (take 10 payload))
                               {"content-length" (str n)})
        garbage (stream-response 206 (byte-array (drop 10 payload))
                                 {"content-range" (str "bytes 10-" (dec n) "/" n "garbage")
                                  "content-length" (str (- n 10))})
        full (stream-response 200 payload {"content-length" (str n)})
        calls (atom [])
        refetch! (fn [headers]
                   (swap! calls conj headers)
                   (if (get headers "Range") garbage full))]
    (try
      (reset! state/db {:download {:cancel-requested false
                                   :download-generation 1}})
      (is (= n (files/save-http-stream! first path nil refetch!)))
      (is (some nil? @calls) "a malformed Content-Range triggers a full rewrite")
      (is (= (seq payload)
             (seq (java.nio.file.Files/readAllBytes (.toPath (io/file path))))))
      (finally
        (.delete (io/file path))))))
