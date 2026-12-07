(ns madek.exporter.perf-log
  "In-memory request timings for the Debug → Performance tab.
  `:madek` entries are outgoing calls to Madek, `:local` entries are calls
  from the UI to this JVM.

  Madek entries also keep response headers and a truncated body preview so
  Cloudflare challenges (403 + challenge HTML) are visible in the UI."
  (:require
   [clj-http.client :as http-client]
   [clojure.string :as string])
  (:import
   [java.time Instant]))

(def ^:private max-entries 1000)

(def ^:private body-preview-limit 4000)

(def ^:private header-value-limit 500)

(defonce ^:private entries* (atom []))

(defonce ^:private seq-no* (atom 0))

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

(defn- body-preview
  "Only capture already-materialized string bodies — never consume streams."
  [body]
  (when (string? body)
    (-> body
        (string/replace #"\s+" " ")
        (string/trim)
        (truncate-str body-preview-limit))))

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
   (let [headers* (header-map headers)
         body* (body-preview body)]
     (cond-> {}
       headers* (assoc :headers headers*)
       body* (assoc :body-preview body*)
       (cloudflare-challenge? status headers* (or body* body))
       (assoc :cloudflare-challenge true))))
  ([resp]
   (when (map? resp)
     (response-details (:status resp) (:headers resp) (:body resp)))))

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
    (response-details (if (integer? status) status nil) headers body)))

(defn- record!
  ([kind method url status start-ns]
   (record! kind method url status start-ns nil))
  ([kind method url status start-ns details]
   (let [entry (cond-> {:id (swap! seq-no* inc)
                        :kind kind
                        :at (str (Instant/now))
                        :method (string/upper-case (name (or method :get)))
                        :url url
                        :status status
                        :ms (elapsed-ms start-ns)
                        :thread (.getName (Thread/currentThread))}
                 (seq details) (merge details))]
     (swap! entries*
            (fn [es]
              (let [v (conj es entry)]
                (if (> (count v) max-entries)
                  (subvec v (- (count v) max-entries))
                  v)))))))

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

(defn- request-authorization [req]
  (or (header-value (:headers req) "authorization")
      (header-value (:headers req) "Authorization")))

(defn auth-kind
  "Classify outbound/inbound Authorization without storing the secret:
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

(defn- with-auth [details req]
  (assoc (or details {}) :auth (auth-kind req)))

(defn wrap-perf
  "clj-http middleware: record method, url, status, duration, auth kind, and
  (when safe) response headers / body preview."
  [client]
  (fn
    ([req]
     (let [start (System/nanoTime)]
       (try
         (let [resp (client req)]
           (record! :madek (:method req) (request-url req) (:status resp) start
                    (with-auth (response-details resp) req))
           resp)
         (catch Exception e
           (record! :madek (:method req) (request-url req) (error-status e) start
                    (with-auth (exception-details e) req))
           (throw e)))))
    ([req respond raise]
     (let [start (System/nanoTime)]
       (client req
               (fn [resp]
                 (record! :madek (:method req) (request-url req) (:status resp) start
                          (with-auth (response-details resp) req))
                 (respond resp))
               (fn [e]
                 (record! :madek (:method req) (request-url req) (error-status e) start
                          (with-auth (exception-details e) req))
                 (raise e)))))))

(def middleware
  "clj-http default-middleware plus timing (outermost)."
  (conj (vec http-client/default-middleware) wrap-perf))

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
                       (with-auth details request))
              resp)
            (catch Throwable e
              (record! :local (:request-method request) uri "ERR" start
                       (with-auth (exception-details e) request))
              (throw e))))))))
