(ns madek.exporter.perf-log
  "In-memory request timings for the Debug → Performance tab.
  `:madek` entries are outgoing calls to Madek, `:local` entries are calls
  from the UI to this JVM.

  Madek entries also keep response headers and a truncated body preview so
  Cloudflare challenges (403 + challenge HTML) are visible in the UI.
  Already-parsed JSON (maps and vectors) is re-serialized into that preview.
  Stream bodies are left unread."
  (:require
   [cheshire.core :as cheshire]
   [clj-http.client :as http-client]
   [clojure.string :as string]
   [madek.exporter.http-redirects :as http-redirects])
  (:import
   [java.io InputStream Reader]
   [java.time Instant]))

(def ^:private max-entries 1000)

(def ^:private body-preview-limit 4000)

(def ^:private header-value-limit 500)

(defonce ^:private entries* (atom []))

(defonce ^:private seq-no* (atom 0))

(defonce ^:private last-id* (ThreadLocal.))

(defn entries [] @entries*)

(defn clear! [] (reset! entries* []))

(defn- elapsed-ms [start-ns]
  (quot (- (System/nanoTime) start-ns) 1000000))

(defn- header-name [k]
  (cond
    (keyword? k) (name k)
    (string? k) k
    :else (str k)))

(defn- truncate-str [s limit]
  (let [s (str s)]
    (if (> (count s) limit)
      (str (subs s 0 (- limit 3)) "...")
      s)))

(defn- header-map [headers]
  (when (map? headers)
    (into (sorted-map)
          (map (fn [[k v]]
                 [(header-name k) (truncate-str v header-value-limit)])
               headers))))

(defn- header-value [headers header-name*]
  (when (map? headers)
    (or (get headers header-name*)
        (get headers (string/lower-case header-name*))
        (some (fn [[k v]]
                (when (and (string? k)
                           (= (string/lower-case k)
                              (string/lower-case header-name*)))
                  v))
              headers))))

(defn- stream-body? [body]
  (or (instance? InputStream body)
      (instance? Reader body)))

(defn- body-preview
  "Truncated preview of an already-materialized body.

  Strings stay whitespace-collapsed text. Parsed JSON (map or vector) is
  serialized with Cheshire, then truncated to `body-preview-limit`.
  InputStreams and Readers are omitted and never read."
  [body]
  (cond
    (string? body)
    (-> body
        (string/replace #"\s+" " ")
        (string/trim)
        (truncate-str body-preview-limit))

    (stream-body? body)
    nil

    (or (map? body) (vector? body))
    (try
      (-> (cheshire/generate-string body)
          (truncate-str body-preview-limit))
      (catch Exception _
        nil))))

(defn- cloudflare-challenge? [status headers body]
  (boolean
   (and (= 403 status)
        (or (when-let [server (some-> (header-value headers "Server") str)]
              (re-find #"(?i)cloudflare" server))
            (and (string? body)
                 (re-find #"(?i)just a moment|cf_chl_|challenge-platform|cdn-cgi/challenge"
                          body))))))

(defn- response-details
  ([status headers body]
   (response-details status headers body nil))
  ([status headers body extra]
   (let [headers* (header-map headers)
         body* (body-preview body)
         redirect-url (or (:redirect-url extra)
                          (:madek/redirect-url extra))
         redirect-from (or (:redirect-from extra)
                           (:madek/redirect-from extra))
         redirected? (boolean
                      (or (:redirected extra)
                          (and redirect-url redirect-from
                               (not= (str redirect-url) (str redirect-from)))))]
     (cond-> {}
       headers* (assoc :headers headers*)
       body* (assoc :body-preview body*)
       redirect-url (assoc :redirect-url (str redirect-url))
       redirect-from (assoc :redirect-from (str redirect-from))
       redirected? (assoc :redirected true)
       (or (cloudflare-challenge? status headers* (or body* body))
           (:cloudflare extra)
           (= :cloudflare-blocked (:type extra)))
       (assoc :cloudflare-challenge true))))
  ([resp]
   (when (map? resp)
     (response-details (:status resp) (:headers resp) (:body resp)
                       (cond-> (select-keys resp [:madek/redirect-url
                                                  :madek/redirect-from
                                                  :redirect-url
                                                  :redirect-from
                                                  :cloudflare
                                                  :type])
                         (:madek/redirected resp) (assoc :redirected true))))))

(defn- exception-details [e]
  (let [data (ex-data e)
        obj (when (map? data) (:object data))
        status (or (:status data)
                   (when (map? obj) (:status obj))
                   "ERR")
        headers (or (:headers data)
                    (when (map? obj) (:headers obj)))
        body (or (:body data)
                 (when (map? obj) (:body obj)))]
    (response-details (if (integer? status) status nil) headers body
                      (when (map? data)
                        (select-keys data [:redirect-url :redirect-from
                                           :redirected :cloudflare :type])))))

(defn- request-authorization [req]
  (or (header-value (:headers req) "authorization")
      (header-value (:headers req) "Authorization")))

(defn- basic-auth-header-value [basic-auth]
  (when (and (vector? basic-auth) (= 2 (count basic-auth)))
    (let [[user pass] basic-auth
          raw (str user ":" pass)
          encoded (.encodeToString (java.util.Base64/getEncoder)
                                   (.getBytes raw "UTF-8"))]
      (str "Basic " encoded))))

(defn- request-authorization-value [req]
  (or (some-> (request-authorization req) str not-empty)
      (basic-auth-header-value (:basic-auth req))))

(defn- request-header-details
  "Request headers for the Performance tab and copy-as-curl (UA, Authorization,
  Accept). Authorization is shown redacted in the UI; curl uses the full value."
  [req]
  (let [headers (:headers req)
        ua (some-> (or (header-value headers "user-agent")
                       (header-value headers "User-Agent"))
                   str not-empty)
        auth (request-authorization-value req)
        accept (some-> (or (header-value headers "accept")
                           (header-value headers "Accept"))
                       str not-empty)
        captured (cond-> (sorted-map)
                   ua (assoc "user-agent" (truncate-str ua header-value-limit))
                   auth (assoc "authorization" (truncate-str auth header-value-limit))
                   accept (assoc "accept" (truncate-str accept header-value-limit)))]
    (when (seq captured)
      {:request-headers captured})))

(defn- record!
  ([kind method url status start-ns]
   (record! kind method url status start-ns nil))
  ([kind method url status start-ns details]
   (let [id (swap! seq-no* inc)
         entry (cond-> {:id id
                        :kind kind
                        :at (str (Instant/now))
                        :method (string/upper-case (name (or method :get)))
                        :url url
                        :status status
                        :ms (elapsed-ms start-ns)
                        :thread (.getName (Thread/currentThread))}
                 (seq details) (merge details))]
     (.set last-id* id)
     (swap! entries*
            (fn [es]
              (let [v (conj es entry)]
                (if (> (count v) max-entries)
                  (subvec v (- (count v) max-entries))
                  v)))))))

(defn last-request-id
  "Id of the entry this thread recorded last (nil if none since
  `forget-last-request-id!`). Requests are synchronous, so the id read right
  after a call identifies that call's entry even with parallel workers."
  []
  (.get last-id*))

(defn forget-last-request-id! []
  (.remove last-id*))

(defn- content-range-star-total
  "Total of a `bytes */total` Content-Range (case/whitespace tolerant), or nil."
  [headers]
  (when-let [raw (some-> (header-value headers "content-range") str)]
    (when-let [[_ total] (re-find #"(?i)^\s*bytes\s+\*/(\d+)\s*$" raw)]
      (Long/parseLong total))))

(defn mark-verified-eof!
  "Flag the entry `request-id` as an accepted `416 Content-Range: bytes */total`
  end-of-file answer. Call only after `total` bytes were actually saved to
  disk; the entry is otherwise indistinguishable from a failed request."
  [request-id total]
  (when request-id
    (swap! entries*
           (fn [es]
             (if-let [idx (->> (range (dec (count es)) -1 -1)
                               (filter #(= request-id (:id (nth es %))))
                               first)]
               (let [e (nth es idx)]
                 (if (and (= 416 (:status e))
                          (= total (content-range-star-total (:headers e))))
                   (assoc-in es [idx :verified-eof] true)
                   es))
               es)))))

(defn- request-url [req]
  (or (:url req)
      (when (and (:scheme req) (:server-name req))
        (str (name (:scheme req)) "://" (:server-name req)
             (when-let [port (:server-port req)]
               (when-not (#{80 443} port) (str ":" port)))
             (:uri req)))
      ""))

(defn- error-status [e]
  (or (:status (ex-data e))
      (some-> e ex-data :object :status)
      "ERR"))

(defn auth-kind
  "Classify outbound/inbound Authorization:
  \"none\" | \"token\" | \"basic\" | \"other\"."
  [req]
  (cond
    (and (map? req) (:basic-auth req)) "basic"
    :else
    (let [auth (some-> (request-authorization req) str string/trim)]
      (cond
        (string/blank? auth) "none"
        (re-find #"(?i)^token(\s|$)" auth) "token"
        (re-find #"(?i)^basic(\s|$)" auth) "basic"
        :else "other"))))

(defn- with-request-meta [details req]
  (merge (or details {})
         {:auth (auth-kind req)}
         (request-header-details req)))

(defn wrap-perf
  "clj-http middleware: record method, url, status, duration, auth kind,
  request headers (for curl), redirect URL, and response headers / body preview."
  [client]
  (fn
    ([req]
     (let [start (System/nanoTime)]
       (try
         (let [resp (client req)]
           (record! :madek (:method req) (request-url req) (:status resp) start
                    (with-request-meta (response-details resp) req))
           resp)
         (catch Exception e
           (record! :madek (:method req) (request-url req) (error-status e) start
                    (with-request-meta (exception-details e) req))
           (throw e)))))
    ([req respond raise]
     (let [start (System/nanoTime)]
       (client req
               (fn [resp]
                 (record! :madek (:method req) (request-url req) (:status resp) start
                          (with-request-meta (response-details resp) req))
                 (respond resp))
               (fn [e]
                 (record! :madek (:method req) (request-url req) (error-status e) start
                          (with-request-meta (exception-details e) req))
                 (raise e)))))))

(def middleware
  "clj-http stack with keep-auth redirects (inside JSON coercion) + timing."
  (http-redirects/build-middleware wrap-perf))

(defn- skip-local? [uri]
  (or (string/starts-with? uri "/chsk")
      (string/starts-with? uri "/debug/performance")
      (re-find #"\.(js|css|map|png|svg|ico|woff2?|ttf|html)$" uri)))

(defn wrap-ring
  "Ring middleware: record UI → JVM requests (not websocket, assets or this
  tab's own polling)."
  [handler]
  (fn [request]
    (let [uri (or (:uri request) "")]
      (if (skip-local? uri)
        (handler request)
        (let [start (System/nanoTime)]
          (try
            (let [resp (handler request)
                  details (when (map? resp)
                            (response-details (:status resp)
                                              (:headers resp)
                                              (:body resp)))]
              (record! :local (:request-method request) uri (:status resp) start
                       (with-request-meta details request))
              resp)
            (catch Throwable e
              (record! :local (:request-method request) uri "ERR" start
                       (with-request-meta (exception-details e) request))
              (throw e))))))))
