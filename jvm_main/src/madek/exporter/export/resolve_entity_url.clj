(ns madek.exporter.export.resolve-entity-url
  "Resolve Madek speaking/custom URLs to permanent UUID URLs.

  Speaking URLs are resolved with the Madek API (`custom_urls` /
  `/api/media-entries|collections/:slug`) using the connection token or
  login. HTML is a fallback: MediaEntry `og:url` and CollectionShow /
  MediaEntryShow React props."
  (:require
   [cheshire.core :as cheshire]
   [clojure.string :as string]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils :refer [presence]])
  (:import
   [java.io IOException InterruptedIOException]
   [java.net SocketTimeoutException URI]))

(def ^:private uuid-re
  #"[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

(def ^:private path-entity-re
  #"^/(sets|entries)/([^/]+)$")

(def ^:private max-redirects 5)

;;; ZHdK Madek is published under two hostnames; Apache 307s the short alias
;;; to the canonical Cloudflare host. Treat them as the same site for the
;;; connection check so pasted speaking URLs still match.
(def ^:private equivalent-hosts
  #{#{"medienarchiv.zhdk.ch" "zhdk.medienarchiv.ch"}})

(defn- normalize-base [url]
  (string/replace (str url) #"/+$" ""))

(defn- hosts-equivalent? [a b]
  (boolean
   (and a b
        (or (= a b)
            (some (fn [group] (and (contains? group a) (contains? group b)))
                  equivalent-hosts)))))

(defn- connection-matches-url?
  "Host/scheme/port of `url` must match the active Madek connection
  (known ZHdK host aliases count as equal)."
  [url]
  (let [conn-url (some-> @state/db :connection :url presence)
        uri (URI. (str url))
        conn (when conn-url (URI. (str conn-url)))]
    (boolean
     (and conn
          (= (.getScheme uri) (.getScheme conn))
          (hosts-equivalent? (.getHost uri) (.getHost conn))
          (= (.getPort uri) (.getPort conn))))))

(defn- entity-type-from-segment [seg]
  (case seg
    "sets" :set
    "entries" :entry
    nil))

(defn- react-type-name [entity-type]
  (case entity-type
    :set "Collection"
    :entry "MediaEntry"
    nil))

(defn- react-show-class-fragment [entity-type]
  (case entity-type
    :set "CollectionShow"
    :entry "MediaEntryShow"
    nil))

(defn- entity-segment [entity-type]
  (case entity-type
    :set "sets"
    :entry "entries"
    nil))

(defn- unescape-html-quotes [html]
  (-> (str html)
      (string/replace "&quot;" "\"")
      (string/replace "&#34;" "\"")
      (string/replace "&#x22;" "\"")))

(defn- extract-uuid-from-og-url
  "Read permanent UUID from `<meta property=\"og:url\">`.
  Madek only emits Open Graph tags for MediaEntry show pages."
  [html entity-type]
  (when (= entity-type :entry)
    (when-let [segment (entity-segment entity-type)]
      (let [content
            (or (second (re-find
                         #"(?is)<meta[^>]*property\s*=\s*[\"']og:url[\"'][^>]*content\s*=\s*[\"']([^\"']+)[\"']"
                         (str html)))
                (second (re-find
                         #"(?is)<meta[^>]*content\s*=\s*[\"']([^\"']+)[\"'][^>]*property\s*=\s*[\"']og:url[\"']"
                         (str html))))]
        (when content
          (try
            (let [path (.getPath (URI. (str content)))
                  m (re-matches path-entity-re path)]
              (when (and m
                         (= segment (nth m 1))
                         (re-matches uuid-re (nth m 2)))
                (nth m 2)))
            (catch Exception _ nil)))))))

(defn- uuid-string [x]
  (when-let [s (some-> x str presence)]
    (when (re-matches uuid-re s) s)))

(defn- uuid-from-show-get
  "UUID from a CollectionShow / MediaEntryShow `get` map."
  [get-map entity-type]
  (when (map? get-map)
    (let [type-name (react-type-name entity-type)
          got-type (or (:type get-map) (get get-map "type"))]
      (when (= type-name got-type)
        (or (uuid-string (:uuid get-map))
            (uuid-string (get get-map "uuid"))
            (when-let [url (or (:url get-map) (get get-map "url"))]
              (when-let [segment (entity-segment entity-type)]
                (when-let [[_ id] (re-matches
                                   (re-pattern (str "^/" segment "/(" (.pattern uuid-re) ")$"))
                                   (str url))]
                  id))))))))

(defn- parse-react-props-json [encoded]
  (try
    (cheshire/parse-string (unescape-html-quotes encoded) true)
    (catch Exception _ nil)))

(defn- extract-uuid-from-react-props
  "CollectionShow / MediaEntryShow React props (sets have no og:url)."
  [html entity-type]
  (when-let [show-class (react-show-class-fragment entity-type)]
    (let [html-s (str html)
          normalized (unescape-html-quotes html-s)
          parse-show-props
          (fn [props-json]
            (when-let [data (parse-react-props-json props-json)]
              (uuid-from-show-get (or (:get data) (get data "get")) entity-type)))
          ;; Prefer structured parse of the matching show component props.
          from-json
          (some (fn [[_ props-json]] (parse-show-props props-json))
                (re-seq
                 (re-pattern
                  (str "(?is)data-react-class\\s*=\\s*\"[^\"]*"
                       (java.util.regex.Pattern/quote show-class)
                       "[^\"]*\"[^>]*data-react-props\\s*=\\s*\"([^\"]+)\""))
                 html-s))
          from-json-alt
          (when-not from-json
            (some (fn [[_ props-json]] (parse-show-props props-json))
                  (re-seq
                   (re-pattern
                    (str "(?is)data-react-props\\s*=\\s*\"([^\"]+)\"[^>]*data-react-class\\s*=\\s*\"[^\"]*"
                         (java.util.regex.Pattern/quote show-class)
                         "[^\"]*\""))
                   html-s)))
          type-name (react-type-name entity-type)
          uuid-s (.pattern uuid-re)
          segment (entity-segment entity-type)
          ;; Loose fallbacks when JSON parse fails.
          from-regex
          (when-not (or from-json from-json-alt)
            (or (second
                 (re-find
                  (re-pattern
                   (str "\"type\"\\s*:\\s*\"" type-name
                        "\"[\\s\\S]{0,400}?\"uuid\"\\s*:\\s*\"(" uuid-s ")\""))
                  normalized))
                (second
                 (re-find
                  (re-pattern
                   (str "\"uuid\"\\s*:\\s*\"(" uuid-s
                        ")\"[\\s\\S]{0,400}?\"type\"\\s*:\\s*\"" type-name "\""))
                  normalized))
                (when segment
                  (second
                   (re-find
                    (re-pattern
                     (str "\"url\"\\s*:\\s*\"/" segment "/(" uuid-s ")\""))
                    normalized)))))]
      (or from-json from-json-alt from-regex))))

(defn extract-entity-uuid-from-html
  "UUID from speaking-URL HTML: og:url for entries; React show props for sets."
  [html entity-type]
  (or (extract-uuid-from-og-url html entity-type)
      (extract-uuid-from-react-props html entity-type)))

(defn- header-value [headers name]
  (when (map? headers)
    (or (get headers name)
        (get headers (string/lower-case name))
        (some (fn [[k v]]
                (when (and (string? k)
                           (= (string/lower-case k) (string/lower-case name)))
                  v))
              headers))))

(defn- cloudflare-blocked-response?
  "True for Cloudflare bot/block pages (403 or challenge HTML)."
  [status headers body]
  (boolean
   (or (and (= 403 status)
            (when-let [server (some-> (header-value headers "Server") str)]
              (re-find #"(?i)cloudflare" server)))
       (and (string? body)
            (re-find #"(?i)attention required!\s*\|\s*cloudflare|just a moment|cf_chl_|challenge-platform|cdn-cgi/challenge"
                     body)))))

(defn- absolute-location [request-url location]
  (let [loc (str location)]
    (if (re-find #"^https?://" loc)
      loc
      (str (.resolve (URI. (str request-url)) loc)))))

(defn- redirect-status? [status]
  (contains? #{301 302 303 307 308} status))

(defn- connection-base-url []
  (some-> @state/db :connection :url presence normalize-base))

(defn- build-uuid-url [base-url entity-segment uuid]
  (str (normalize-base base-url) "/" entity-segment "/" uuid))

(defn- parse-json-body [body]
  (cond
    (map? body) body
    (string? body) (when (not-empty (string/trim body))
                     (try
                       (cheshire/parse-string body true)
                       (catch Exception _ nil)))
    :else nil))

(defn- http-get-follow
  "GET with manual redirect following so Authorization is re-sent cross-host."
  [url accept]
  (let [base-opts (-> (state/connection-http-options)
                      (assoc :as :text
                             :throw-exceptions false
                             ;; Disable HttpClient auto-redirects; we re-send
                             ;; Authorization ourselves on cross-host 307s.
                             :follow-redirects false
                             :redirect-strategy :none
                             :coerce :false)
                      (update :headers
                              merge
                              {"accept" accept}
                              (get (state/connection-http-options) :headers)))]
    (loop [url url
           hops 0]
      (when (> hops max-redirects)
        (throw (ex-info "Too many redirects while resolving speaking URL"
                        {:type :resolve-entity-url-failed})))
      (let [response (request-log/http-get url base-opts)
            status (:status response)
            headers (:headers response)
            body (:body response)
            location (some-> (header-value headers "Location") str presence)]
        (cond
          (and (redirect-status? status) location)
          (recur (absolute-location url location) (inc hops))

          :else
          {:status status :headers headers :body body :final-url url})))))

(defn- throw-cloudflare! [status]
  (throw (ex-info "Requests are blocked, try using a VPN"
                  {:type :resolve-entity-url-failed
                   :status status
                   :cloudflare true})))

;;; API resolve (preferred for speaking URLs) #################################

(defn- uuid-from-custom-url-row [row entity-type]
  (when (map? row)
    (case entity-type
      :entry (uuid-string (or (:media_entry_id row) (get row "media_entry_id")))
      :set (uuid-string (or (:collection_id row) (get row "collection_id")))
      nil)))

(defn- resolve-via-api-v2-custom-url
  "GET /api-v2/custom_urls/:id → media_entry_id or collection_id."
  [slug entity-type]
  (when-let [base (connection-base-url)]
    (let [{:keys [status headers body]}
          (http-get-follow (str base "/api-v2/custom_urls/" slug) "application/json")]
      (cond
        (cloudflare-blocked-response? status headers body)
        (throw-cloudflare! status)

        (and (integer? status) (<= 200 status 299))
        (let [data (parse-json-body body)
              row (cond
                    (map? data) data
                    (sequential? data) (first data)
                    :else nil)]
          (uuid-from-custom-url-row row entity-type))

        :else
        nil))))

(defn- api-entity-path [entity-type slug]
  (case entity-type
    :entry (str "/api/media-entries/" slug)
    :set (str "/api/collections/" slug)
    nil))

(defn- uuid-from-entity-json [data]
  (or (uuid-string (:id data))
      (uuid-string (get data "id"))
      (uuid-string (get-in data [:get :id]))
      (uuid-string (get-in data ["get" "id"]))))

(defn- uuid-from-location-or-url [url]
  (when-let [path (some-> url str URI. .getPath)]
    (or (when-let [[_ _ id] (re-matches path-entity-re path)]
          (uuid-string id))
        (when-let [[_ id] (re-find #"/api/(?:media-entries|collections)/([^/?#]+)" path)]
          (uuid-string id)))))

(defn- resolve-via-api-entity
  "GET /api/media-entries|collections/:slug (Madek accepts custom_url ids)."
  [slug entity-type]
  (when-let [base (connection-base-url)]
    (when-let [path (api-entity-path entity-type slug)]
      (let [{:keys [status headers body final-url]}
            (http-get-follow (str base path)
                             "application/json-roa+json, application/json")]
        (cond
          (cloudflare-blocked-response? status headers body)
          (throw-cloudflare! status)

          (and (integer? status) (<= 200 status 299))
          (or (uuid-from-entity-json (parse-json-body body))
              (uuid-from-location-or-url final-url))

          :else
          nil)))))

(defn- resolve-uuid-via-api
  "API lookup; Cloudflare on one endpoint falls through to the next."
  [slug entity-type]
  (let [cf-status (atom nil)
        try-one (fn [f]
                  (try
                    (f)
                    (catch clojure.lang.ExceptionInfo e
                      (if (:cloudflare (ex-data e))
                        (do (reset! cf-status (:status (ex-data e))) nil)
                        (throw e)))))]
    (or (try-one #(resolve-via-api-v2-custom-url slug entity-type))
        (try-one #(resolve-via-api-entity slug entity-type))
        (when-let [st @cf-status]
          (throw-cloudflare! st)))))

;;; HTML fallback #############################################################

(defn- fetch-html [url]
  (let [{:keys [status headers body]}
        (http-get-follow url "text/html")]
    (cond
      (cloudflare-blocked-response? status headers body)
      (throw-cloudflare! status)

      (not (and (integer? status) (<= 200 status 299) (string? body)))
      (throw (ex-info (str "Could not fetch entity page (HTTP "
                           (or status "?") ")")
                      {:type :resolve-entity-url-failed
                       :status status}))

      :else
      body)))

(defn parse-entity-path
  "Return {:entity-type :set|:entry :entity-id uuid-or-slug :uuid? bool
           :entity-segment \"sets\"|\"entries\"} or nil."
  [url]
  (try
    (let [uri (URI. (str url))
          path (.getPath uri)
          m (re-matches path-entity-re path)]
      (when m
        (let [seg (nth m 1)
              id (nth m 2)
              entity-type (entity-type-from-segment seg)
              uuid? (boolean (re-matches uuid-re id))]
          (when entity-type
            {:entity-type entity-type
             :entity-id id
             :uuid? uuid?
             :entity-segment seg
             :scheme (.getScheme uri)
             :host (.getHost uri)
             :port (.getPort uri)
             :base (str (.getScheme uri) "://" (.getHost uri)
                        (let [p (.getPort uri)]
                          (when (and p (pos? p)) (str ":" p))))}))))
    (catch Exception _ nil)))

(defn- resolve-uuid-from-html-page
  "GET speaking URL HTML and extract UUID (og:url for entries, React for sets).
  Cloudflare is rethrown so `resolve-url` can fall through to API and still
  surface the VPN hint if every path is blocked."
  [url entity-type]
  (extract-entity-uuid-from-html (fetch-html url) entity-type))

(defn- interrupt-io?
  "True for thread interrupts. Socket timeouts are recoverable I/O."
  [e]
  (cond
    (nil? e) false
    (instance? InterruptedException e) true
    (instance? SocketTimeoutException e) false
    (instance? InterruptedIOException e) true
    :else (recur (.getCause e))))

(defn- try-resolve-step
  "Run `f`; on Cloudflare return {:cloudflare status}, else {:uuid s} or nil.
  Recoverable I/O failures (including socket timeouts) fall through to the next
  candidate. Real interrupts are rethrown."
  [f]
  (try
    (when-let [uuid (f)]
      {:uuid uuid})
    (catch InterruptedException e
      (throw e))
    (catch clojure.lang.ExceptionInfo e
      (let [data (ex-data e)]
        (cond
          (:cloudflare data)
          {:cloudflare (:status data)}

          (= :resolve-entity-url-failed (:type data))
          nil

          :else
          (throw e))))
    (catch IOException e
      (if (interrupt-io? e)
        (throw e)
        nil))))

(defn resolve-url
  "Resolve a Madek set/entry URL to its permanent UUID form.

  - UUID URLs are returned as-is.
  - Speaking URLs: prefer Madek API (`custom_urls`, then entity slug),
    then HTML (`og:url` / React show props)."
  [url]
  (let [url (some-> url str string/trim presence)]
    (when-not url
      (throw (ex-info "URL is required" {:type :resolve-entity-url-failed})))
    (when-not (connection-matches-url? url)
      (throw (ex-info "URL host must match the active connection"
                      {:type :resolve-entity-url-failed})))
    (let [{:keys [entity-type entity-id uuid? entity-segment base] :as parsed}
          (parse-entity-path url)]
      (when-not parsed
        (throw (ex-info "URL path must be /sets/… or /entries/…"
                        {:type :resolve-entity-url-failed})))
      (if uuid?
        {:url url
         :uuid-url url
         :entity-id entity-id
         :entity-type entity-type
         :speaking false}
        (let [html-step #(resolve-uuid-from-html-page url entity-type)
              api-step #(resolve-uuid-via-api entity-id entity-type)
              steps [api-step html-step]
              outcome (reduce
                       (fn [acc step]
                         (if (:uuid acc)
                           acc
                           (let [r (try-resolve-step step)]
                             (cond
                               (:uuid r) r
                               (:cloudflare r)
                               (assoc acc :cloudflare (or (:cloudflare acc)
                                                         (:cloudflare r)))
                               :else acc))))
                       {}
                       steps)
              uuid (:uuid outcome)]
          (when-not uuid
            (if (:cloudflare outcome)
              (throw-cloudflare! (:cloudflare outcome))
              (throw (ex-info
                      (if (= entity-type :set)
                        "Could not resolve speaking set URL to a UUID via API or HTML"
                        "Could not resolve speaking URL to a UUID via API or HTML")
                      {:type :resolve-entity-url-failed}))))
          (let [uuid-base (or (connection-base-url) base)
                uuid-url (build-uuid-url uuid-base entity-segment uuid)]
            {:url url
             :uuid-url uuid-url
             :entity-id uuid
             :entity-type entity-type
             :speaking true}))))))
