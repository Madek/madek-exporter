(ns madek.exporter.http-redirects
  "Follow HTTP redirects while keeping Authorization.

  Apache HttpClient (used by clj-http) strips Authorization on cross-host
  redirects. Madek's short host alias (`medienarchiv.zhdk.ch`) 307s `/api` to
  the canonical host (`zhdk.medienarchiv.ch`). We re-send the token on that hop
  and remember the suggested origin for later JSON-ROA `/api` calls.

  `/api-v2` stays on the configured (alias) host — it is served there without
  redirect; rewriting it onto Cloudflare would invite bot challenges.

  Important: this middleware must sit *inside* `wrap-output-coercion` so a 307
  HTML body is not parsed as JSON before redirects are followed."
  (:require
   [clj-http.client :as http-client]
   [clojure.string :as string]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils :refer [presence]])
  (:import
   [java.net URI URL]))

(def ^:private max-redirects 5)

(def ^:private redirect-statuses #{301 302 303 307 308})

;;; ZHdK publishes Madek under two hostnames; Apache 307s the short alias to
;;; the canonical Cloudflare host. Treat them as the same site.
(def equivalent-hosts
  #{#{"medienarchiv.zhdk.ch" "zhdk.medienarchiv.ch"}})

(def cloudflare-blocked-message
  "Requests are blocked, try using a VPN")

(defn- header-value [headers header-name]
  (when (map? headers)
    (or (get headers header-name)
        (get headers (string/lower-case header-name))
        (get headers (keyword header-name))
        (get headers (keyword (string/lower-case header-name)))
        (some (fn [[k v]]
                (when (and (string? k)
                           (= (string/lower-case k)
                              (string/lower-case header-name)))
                  v))
              headers))))

(defn- request-url [req]
  (or (:url req)
      (when (and (:scheme req) (:server-name req))
        (str (name (:scheme req)) "://" (:server-name req)
             (when-let [port (:server-port req)]
               (when-not (#{80 443} port) (str ":" port)))
             (:uri req)))
      ""))

(defn- absolute-url [base location]
  (str (URL. (URL. (str base)) (str location))))

(defn- normalize-base [url]
  (string/replace (str url) #"/+$" ""))

(defn- origin-of [url]
  (try
    (let [uri (URI. (str url))
          scheme (.getScheme uri)
          host (.getHost uri)
          port (.getPort uri)]
      (when (and scheme host)
        (str scheme "://" host
             (when (and port (pos? port)) (str ":" port)))))
    (catch Exception _ nil)))

(defn hosts-equivalent? [a b]
  (boolean
   (and a b
        (or (= a b)
            (some (fn [group] (and (contains? group a) (contains? group b)))
                  equivalent-hosts)))))

(defn- api-roa-path? [url]
  (boolean
   (when-let [path (try (.getPath (URI. (str url))) (catch Exception _ nil))]
     (and (re-find #"^/api(/|$)" path)
          (not (re-find #"^/api-v2(/|$)" path))))))

(defn adopt-suggested-url!
  "Remember the canonical origin after an alias → CF `/api` redirect so later
  JSON-ROA calls can hit `zhdk.medienarchiv.ch` directly."
  [from-url to-url]
  (let [from (origin-of from-url)
        to (origin-of to-url)
        from-host (some-> from URI. .getHost)
        to-host (some-> to URI. .getHost)]
    (when (and from to
               (not= (normalize-base from) (normalize-base to))
               (hosts-equivalent? from-host to-host)
               (api-roa-path? to-url)
               (some-> @state/db :connection :url presence))
      (let [suggested (normalize-base to)]
        (when (not= suggested
                    (some-> @state/db :connection :suggested-url normalize-base))
          (swap! state/db assoc-in [:connection :suggested-url] suggested)
          suggested)))))

(defn- cloudflare-challenge-response? [status headers body]
  (boolean
   (or (and (= 403 status)
            (when-let [server (some-> (header-value headers "Server") str)]
              (re-find #"(?i)cloudflare" server)))
       (and (string? body)
            (re-find #"(?i)attention required!\s*\|\s*cloudflare|just a moment|cf_chl_|challenge-platform|cdn-cgi/challenge"
                     body)))))

(defn- throw-cloudflare!
  ([status] (throw-cloudflare! status nil nil nil nil))
  ([status headers body redirect-from redirect-url]
   (throw (ex-info cloudflare-blocked-message
                   (cond-> {:type :cloudflare-blocked
                            :status status
                            :cloudflare true}
                     headers (assoc :headers headers)
                     body (assoc :body body)
                     redirect-from (assoc :redirect-from redirect-from)
                     redirect-url (assoc :redirect-url redirect-url))))))

(defn- redirect-request
  "Build the next request for Location. Keeps Authorization / User-Agent."
  [req next-url status]
  (let [to-get? (contains? #{301 302 303} status)
        method (if to-get?
                 :get
                 (or (:request-method req) (:method req) :get))
        parsed (http-client/parse-url next-url)]
    (cond-> (-> req
                (merge parsed)
                (dissoc :query-params)
                (assoc :url next-url
                       :request-method method
                       :method method
                       :redirect-strategy :none
                       :follow-redirects false))
      to-get? (dissoc :body :body-type))))

(defn- with-redirect-meta [resp start-url final-url]
  (let [start (normalize-base start-url)
        final (normalize-base final-url)
        redirected? (and start final (not= start final))]
    (cond-> resp
      redirected?
      (assoc :madek/redirect-from start
             :madek/redirect-url final
             :madek/redirected true))))

(defn- maybe-throw-cloudflare! [resp start-url final-url]
  (let [start (normalize-base start-url)
        final (normalize-base final-url)
        redirected? (and start final (not= start final))]
    (when (cloudflare-challenge-response? (:status resp) (:headers resp) (:body resp))
      (throw (ex-info cloudflare-blocked-message
                      (cond-> {:type :cloudflare-blocked
                               :status (:status resp)
                               :cloudflare true
                               :headers (:headers resp)
                               :body (:body resp)
                               :redirect-url final}
                        redirected? (assoc :redirect-from start
                                           :redirected true)))))
    (with-redirect-meta resp start-url final-url)))

(defn- finish-response! [start-url final-req resp]
  (let [final-url (request-url final-req)]
    ;; Adopt before CF throw: alias → canonical `/api` redirect must update
    ;; `:suggested-url` even when Cloudflare then blocks, so download/ROA
    ;; retries hit `zhdk.medienarchiv.ch` directly instead of the alias again.
    (adopt-suggested-url! start-url final-url)
    (maybe-throw-cloudflare! resp start-url final-url)))

(defn wrap-redirects-keep-auth
  "clj-http middleware: disable HttpClient auto-redirects and re-issue the
  request to Location with the same Authorization header.

  Must run before wrap-output-coercion so 307 HTML is not parsed as JSON.
  On a successful `/api` hop to an equivalent host, stores `:suggested-url`."
  [client]
  (fn
    ([req]
     (let [start-url (request-url req)]
       (loop [req (assoc req
                         :redirect-strategy :none
                         :follow-redirects false)
              hops 0]
         (when (> hops max-redirects)
           (throw (ex-info "Too many redirects while calling Madek"
                           {:type :http-redirect-limit
                            :url (request-url req)})))
         (let [resp (client req)
               status (:status resp)
               location (some-> (header-value (:headers resp) "location")
                                str
                                not-empty)]
           (if (and (contains? redirect-statuses status) location)
             (recur (redirect-request req
                                      (absolute-url (request-url req) location)
                                      status)
                    (inc hops))
             (finish-response! start-url req resp))))))
    ([req respond raise]
     (let [start-url (request-url req)]
       (letfn [(step [req hops]
                 (when (> hops max-redirects)
                   (raise (ex-info "Too many redirects while calling Madek"
                                   {:type :http-redirect-limit
                                    :url (request-url req)})))
                 (client (assoc req
                                :redirect-strategy :none
                                :follow-redirects false)
                         (fn [resp]
                           (try
                             (let [status (:status resp)
                                   location (some-> (header-value (:headers resp)
                                                                  "location")
                                                    str
                                                    not-empty)]
                               (if (and (contains? redirect-statuses status)
                                        location)
                                 (step (redirect-request
                                        req
                                        (absolute-url (request-url req) location)
                                        status)
                                       (inc hops))
                                 (respond (finish-response! start-url req resp))))
                             (catch Exception e
                               (raise e))))
                         raise))]
         (step req 0))))))

(defn insert-before-output-coercion
  "Place keep-auth inside the default stack so redirects run before JSON coerce.

  clj-http reduces middleware left→right: earlier entries sit closer to the
  HTTP client and see responses first."
  [middleware-vec]
  (let [v (vec middleware-vec)
        idx (.indexOf v http-client/wrap-output-coercion)]
    (if (neg? idx)
      (into [wrap-redirects-keep-auth] v)
      (into (subvec v 0 idx)
            (cons wrap-redirects-keep-auth (subvec v idx))))))

(defn build-middleware
  "Default clj-http middleware with keep-auth redirects, then `extra-outer`
  wrappers (timing / request-log) as outermost."
  [& extra-outer]
  (into (insert-before-output-coercion http-client/default-middleware)
        extra-outer))
