(ns madek.app.front.debug
  (:require-macros
    [cljs.core.async.macros :refer [go]])
  (:require
    [accountant.core :as accountant]
    [cljs-http.client :as http]
    [cljs.core.async :refer [<!]]
    [fipp.edn :refer [pprint]]
    [reagent.core :as reagent]
    [madek.app.front.breadcrumb :as breadcrumb]
    [madek.app.front.i18n :as i18n]
    [madek.app.front.state :as state]
    [clojure.string :as string]
    [clojure.walk]
    ))

(defonce active-tab* (reagent/atom :state))

(defn fix-path [path]
  (string/replace path #"^/\w:" ""))

(defn- redact-request-entry [entry]
  (let [params (get-in entry [:request :json-params])]
    (cond-> entry
      (get params :password)
      (assoc-in [:request :json-params :password] "***redacted***")
      (get params :api-token)
      (assoc-in [:request :json-params :api-token] "***redacted***")
      (get params "password")
      (assoc-in [:request :json-params "password"] "***redacted***")
      (get params "api-token")
      (assoc-in [:request :json-params "api-token"] "***redacted***"))))

(defn- redact-client-db [db]
  (cond-> db
    (get-in db [:connection :form :password])
    (assoc-in [:connection :form :password] "***redacted***")
    (get-in db [:connection :form :api-token])
    (assoc-in [:connection :form :api-token] "***redacted***")
    (:requests db)
    (update :requests
            (fn [reqs]
              (into {}
                    (map (fn [[id entry]]
                           [id (redact-request-entry entry)])
                         reqs))))))

(defn state-content []
  [:div.content
   [:div.form
    [:div.form-group
     [:input {:type :checkbox :on-click #(swap! state/client-db assoc :debug (-> @state/client-db :debug not))
              :checked (-> @state/client-db :debug)}]
     (i18n/t :debug/show-per-page)]]

   [:p (i18n/t :debug/electron-main)
    (if (empty? @state/electron-main-db)
      (i18n/t :debug/waiting)
      (i18n/t :debug/connected))]
   [:p (i18n/t :debug/jvm-main)
    (if (:jvm-main-options  @state/jvm-main-db)
      (i18n/t :debug/connected)
      (i18n/t :debug/waiting))]
   [:div.jvm-main-db
    [:h3 "Electron-main DB"]
    [:pre
     (with-out-str (pprint @state/electron-main-db))]]
   [:div.jvm-main-db
    [:h3 "JVM-main DB"]
    [:pre
     (with-out-str (pprint @state/jvm-main-db))]]
   [:div.current-page
    [:h3 "Current Page"]
    [:pre
     (with-out-str (pprint @state/current-page))]]
   [:div.app-db
    [:h3 "Client DB"]
    [:pre
     (with-out-str (pprint (redact-client-db @state/client-db)))]]
   ])

(defn logs-content []
  (let [logs (-> @state/client-db :app-logs)]
    [:div.content
     [:div.form-group
      [:button.btn.btn-default
       {:on-click #(swap! state/client-db assoc :app-logs [])}
       (i18n/t :debug/clear-logs)]]
     (if (seq logs)
       [:pre
        (with-out-str
          (pprint (reverse logs)))]
       [:div.alert.alert-info
        [:p (i18n/t :debug/no-logs)]])]))

;;; performance / failed helpers ;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

(def ^:private SLOW-MS 1000)

(def ^:private MAX-ROWS 500)

(def ^:private uuid-re
  #"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

(defonce perf-entries* (reagent/atom []))

(defonce perf-kind* (reagent/atom :all))

(defonce perf-api* (reagent/atom :all))

(defonce perf-status* (reagent/atom :all))

(defonce perf-route* (reagent/atom :all))

(defonce perf-filter* (reagent/atom ""))

(defonce perf-sort-by-duration* (reagent/atom false))

(defonce perf-auto-refresh* (reagent/atom true))

(defonce perf-expanded* (reagent/atom #{}))

(defonce failed-expanded* (reagent/atom #{}))

(defonce refetching-urls* (reagent/atom #{}))

(defonce refetch-message* (reagent/atom nil))

(defn- perf-url []
  (str "http://localhost:"
       (-> @state/electron-main-db :jvm-process :port)
       "/debug/performance"))

(defn- fetch-perf! []
  (go (let [resp (<! (http/get (perf-url)
                               {:headers {"accept" "application/json"}}))]
        (when (:success resp)
          (reset! perf-entries* (vec (-> resp :body :entries)))))))

(defn- clear-perf! []
  (go (<! (http/delete (perf-url)))
      (reset! perf-entries* [])
      (reset! perf-expanded* #{})
      (reset! failed-expanded* #{})))

(defn- refetch-url!
  "Re-run a Madek GET via the JVM (current credentials). Result lands in the
  performance log; then refresh the list."
  [url]
  (let [url (str url)]
    (when (and (not (string/blank? url))
               (not (contains? @refetching-urls* url)))
      (swap! refetching-urls* conj url)
      (reset! refetch-message* nil)
      (go (try
            (let [resp (<! (http/post (str (perf-url) "/refetch")
                                      {:json-params {:url url :method "GET"}
                                       :headers {"accept" "application/json"
                                                 "content-type" "application/json"}}))
                  body (:body resp)
                  status (or (:status body) (:status resp))]
              (if (or (:success resp) (:ok body))
                (reset! refetch-message*
                        (i18n/t :debug/failed-refetch-done
                                {:status (str (or (:status body) "?"))
                                 :api (name (or (api-tag url) :other))}))
                (reset! refetch-message*
                        (i18n/t :debug/failed-refetch-error
                                {:error (or (:error body)
                                            (str "HTTP " status))})))
              (<! (fetch-perf!)))
            (finally
              (swap! refetching-urls* disj url)))))))

(defn- refetch-both!
  [entry equivalent]
  (when-let [u1 (some-> entry :url str not-empty)]
    (refetch-url! u1))
  (when-let [u2 (some-> equivalent :url str not-empty)]
    (when (not= u2 (some-> entry :url str))
      (refetch-url! u2))))

(defn- format-time [at]
  (.format (js/moment at) "HH:mm:ss.SSS"))

(defn- toggle-expand! [atom* id]
  (swap! atom*
         (fn [ids]
           (if (contains? ids id)
             (disj ids id)
             (conj ids id)))))

(defn- toggle-perf-expand! [id]
  (toggle-expand! perf-expanded* id))

(defn- toggle-failed-expand! [id]
  (toggle-expand! failed-expanded* id))

(defn- entry-kind [entry]
  (str (:kind entry)))

(defn- madek-entry? [entry]
  (= "madek" (entry-kind entry)))

(defn- failed-status? [status]
  (or (= "ERR" (str status))
      (and (number? status) (>= status 400))))

(defn- success-2xx? [status]
  (and (number? status) (<= 200 status 299)))

(defn- failed-entry? [entry]
  (failed-status? (:status entry)))

(defn- api-tag
  "Classify a Madek URL as :api, :api-v2, or nil."
  [url]
  (let [s (str url)]
    (cond
      (re-find #"/api-v2(/|\?|$)" s) :api-v2
      (re-find #"/api(/|\?|$)" s) :api
      :else nil)))

(defn- url-path-and-query [url]
  (or (second (re-find #"^https?://[^/?#]+(.*)$" (str url)))
      (str url)))

(defn- strip-query [path]
  (or (first (string/split (str path) #"\?" 2)) path))

(defn- strip-trailing-slash [path]
  (if (and (string? path)
           (> (count path) 1)
           (string/ends-with? path "/"))
    (subs path 0 (dec (count path)))
    path))

(defn- api-neutral-path
  "Path with /api and /api-v2 collapsed so counterparts share a key.
  Query strings are ignored (api-v2 pagination params often differ)."
  [url]
  (-> (url-path-and-query url)
      strip-query
      (string/replace #"/api-v2" "/{api}")
      (string/replace #"/api" "/{api}")
      strip-trailing-slash))

(defn- strip-api-prefix
  "Drop leading /api-v2 or /api from a path."
  [path]
  (-> (str path)
      (string/replace #"^/api-v2" "")
      (string/replace #"^/api" "")))

(defn- api-prefix [tag]
  (case tag :api-v2 "/api-v2" "/api"))

(defn- export-path-equivalents
  "Known exporter path pairs that are not literal /api ↔ /api-v2 twins.
  Returns distinct resource paths (no API prefix, trailing slash stripped)."
  [resource-path]
  (let [p (strip-trailing-slash (str resource-path))
        add (fn [s from to]
              (when (string/ends-with? s from)
                (str (subs s 0 (- (count s) (count from))) to)))]
    (->> [p
          (add p "/meta-data-related" "/meta-data")
          (add p "/meta-data" "/meta-data-related")
          (add p "/media-files" "/media-file")
          (add p "/media-file" "/media-files")]
         (remove nil?)
         distinct
         vec)))

(defn- counterpart-neutral-paths
  "api-neutral paths to try when pairing a failed Madek URL."
  [url]
  (->> (export-path-equivalents (strip-api-prefix (strip-query (url-path-and-query url))))
       (map #(str "/{api}" %))
       (map strip-trailing-slash)
       distinct
       vec))

(defn- rewrite-counterpart-url
  "Rebuild the URL on the opposite API, applying export path mappings.
  Prefer the functional twin (meta-data-related ↔ meta-data, media-files ↔ media-file)."
  [url to-tag]
  (let [from-tag (api-tag url)
        full (str url)
        origin (or (second (re-find #"^(https?://[^/?#]+)" full)) "")
        resource (-> full
                     url-path-and-query
                     strip-query
                     strip-api-prefix
                     strip-trailing-slash)
        mapped (cond
                 (and (= from-tag :api-v2) (= to-tag :api)
                      (string/ends-with? resource "/meta-data-related"))
                 (string/replace resource #"/meta-data-related$" "/meta-data")

                 (and (= from-tag :api) (= to-tag :api-v2)
                      (string/ends-with? resource "/meta-data")
                      (not (string/ends-with? resource "/meta-data-related")))
                 (str resource "-related")

                 (and (= from-tag :api-v2) (= to-tag :api)
                      (string/ends-with? resource "/media-files"))
                 (string/replace resource #"/media-files$" "/media-file")

                 (and (= from-tag :api) (= to-tag :api-v2)
                      (string/ends-with? resource "/media-file"))
                 (str resource "s")

                 :else resource)
        resource* (if (string/starts-with? (str mapped) "/")
                    mapped
                    (str "/" mapped))]
    (str origin (api-prefix to-tag) resource* "/")))

(defn- match-key [entry]
  [(string/upper-case (str (or (:method entry) "GET")))
   (api-neutral-path (:url entry))])

(defn- match-key-for [method neutral-path]
  [(string/upper-case (str (or method "GET")))
   (strip-trailing-slash (str neutral-path))])

(defn- route-pattern
  "Stable route label for filters (UUIDs → {id}, no query)."
  [url]
  (-> (url-path-and-query url)
      strip-query
      (string/replace uuid-re "{id}")
      strip-trailing-slash))

(defn- status-key [status]
  (str status))

(defn- opposite-api-tag [tag]
  (case tag :api :api-v2 :api-v2 :api nil))

(defn- find-captured-equivalent
  "Best captured /api ↔ /api-v2 counterpart: same method, opposite API, and
  either the same path or a known export equivalent (e.g. meta-data-related ↔
  meta-data). Never pairs two /api (or two /api-v2) retries."
  [entry by-key]
  (let [method (or (:method entry) "GET")
        tag (api-tag (:url entry))
        want (opposite-api-tag tag)]
    (when want
      (->> (counterpart-neutral-paths (:url entry))
           (mapcat (fn [neutral]
                     (or (get by-key (match-key-for method neutral)) [])))
           (filter #(and (not= (:id %) (:id entry))
                         (= want (api-tag (:url %)))))
           last))))

(defn- synthetic-equivalent
  "Reconstructed counterpart URL when nothing was logged this session.
  Keeps request headers so 'Copy as curl' still works."
  [entry]
  (when-let [want (opposite-api-tag (api-tag (:url entry)))]
    {:id (str "synthetic-" (:id entry))
     :synthetic true
     :kind "madek"
     :method (or (:method entry) "GET")
     :url (rewrite-counterpart-url (:url entry) want)
     :request-headers (:request-headers entry)
     :status nil
     :ms nil
     :headers nil
     :body-preview nil}))

(defn- find-equivalent
  "Captured Gegenstück if present; otherwise a synthetic reconstructed URL."
  [entry by-key]
  (or (find-captured-equivalent entry by-key)
      (synthetic-equivalent entry)))

(defn- entries-by-match-key [entries]
  (group-by match-key entries))

(defn- matches-perf-filter? [term entry]
  (or (empty? term)
      (some #(string/includes?
              (string/lower-case (str %))
              term)
            (concat
             ((juxt :kind :method :status :ms :thread :url :at :auth
                    :body-preview :cloudflare-challenge :redirect-url
                    :redirect-from :redirected)
              entry)
             [(route-pattern (:url entry))]
             (map str (vals (:headers entry)))
             (map str (vals (:request-headers entry)))))))

(defn- unique-sorted [xs]
  (->> xs (remove string/blank?) distinct sort vec))

(defn- available-routes [entries]
  (unique-sorted (map #(route-pattern (:url %)) entries)))

(defn- available-statuses [entries]
  (unique-sorted (map #(status-key (:status %)) entries)))

(defn- matches-api-filter? [api entry]
  (case api
    :all true
    :api (= :api (api-tag (:url entry)))
    :api-v2 (= :api-v2 (api-tag (:url entry)))
    :other (nil? (api-tag (:url entry)))
    true))

(defn- filter-value-str [v]
  (cond
    (= :all v) "all"
    (keyword? v) (name v)
    :else (str v)))

(defn- matches-status-filter? [status entry]
  (let [s (filter-value-str status)]
    (cond
      (= :all status) true
      (= "not-2xx" s) (not (success-2xx? (:status entry)))
      :else (= s (status-key (:status entry))))))

(defn- matches-route-filter? [route entry]
  (or (= :all route)
      (= (filter-value-str route) (route-pattern (:url entry)))))

(defn- visible-entries []
  (let [kind @perf-kind*
        api @perf-api*
        status @perf-status*
        route @perf-route*
        term (string/lower-case (string/trim @perf-filter*))]
    (cond->> @perf-entries*
      (not= :all kind) (filter #(= (name kind) (entry-kind %)))
      (not= :all api) (filter #(matches-api-filter? api %))
      (not= :all status) (filter #(matches-status-filter? status %))
      (not= :all route) (filter #(matches-route-filter? route %))
      (seq term) (filter #(matches-perf-filter? term %))
      true reverse
      @perf-sort-by-duration* (sort-by :ms >)
      true (take MAX-ROWS))))

(defn- failed-pairs []
  (let [entries @perf-entries*
        madek (filter madek-entry? entries)
        by-key (entries-by-match-key madek)
        failed (->> madek (filter failed-entry?) reverse vec)]
    (mapv (fn [entry]
            {:entry entry
             :equivalent (find-equivalent entry by-key)})
          failed)))

(defn- perf-summary [entries]
  (let [ms (map :ms entries)]
    [:p.text-muted
     (i18n/t :debug/perf-summary
             {:count (count entries)
              :total (reduce + 0 ms)
              :max (if (seq ms) (apply max ms) 0)})]))

(defn- headers-table [headers]
  [:table.table.table-condensed {:style {:margin-bottom 0}}
   [:tbody
    (for [[k v] (sort-by (comp str first) headers)]
      ^{:key (str k)}
      [:tr
       [:th {:style {:width "30%" :white-space "nowrap"}} [:code (str k)]]
       [:td {:style {:word-break "break-all"}} (str v)]])]])

(defn- redirected? [entry]
  (boolean (or (:redirected entry)
               (and (:redirect-url entry)
                    (:redirect-from entry)
                    (not= (:redirect-url entry) (:redirect-from entry))))))

(defn- response-headers-for-display
  "Response headers plus followed redirect URL when present."
  [{:keys [headers redirect-url redirect-from] :as entry}]
  (cond-> (into {} headers)
    (redirected? entry) (assoc "redirected" "true")
    redirect-from (assoc "redirect-from" redirect-from)
    redirect-url (assoc "redirect-url" redirect-url)))

(defonce curl-copied* (reagent/atom nil))

(defn- shell-quote [s]
  (str "'" (string/replace (str s) "'" "'\\''") "'"))

(defn- local-jvm-base []
  (when-let [port (some-> @state/electron-main-db :jvm-process :port)]
    (str "http://localhost:" port)))

(defn- curl-url [entry]
  (let [raw (or (when (redirected? entry) (:redirect-url entry))
                (:url entry)
                "")]
    (if (and (= "local" (entry-kind entry))
             (string/starts-with? (str raw) "/"))
      (str (or (local-jvm-base) "http://localhost") raw)
      (str raw))))

(defn- entry->curl [entry]
  (let [method (string/upper-case (str (or (:method entry) "GET")))
        url (curl-url entry)
        headers (or (:request-headers entry) {})
        header-args (map (fn [[k v]]
                           (str "-H " (shell-quote (str k ": " v))))
                         (sort-by (comp string/lower-case str first) headers))]
    (string/join " \\\n  "
                 (into [(str "curl --location --request " method)
                        (shell-quote url)]
                       header-args))))

(defn- copy-text! [text]
  (if (and (exists? js/navigator)
           (.-clipboard js/navigator)
           (.-writeText (.-clipboard js/navigator)))
    (.writeText (.-clipboard js/navigator) text)
    (let [el (.createElement js/document "textarea")]
      (set! (.-value el) text)
      (.appendChild (.-body js/document) el)
      (.select el)
      (.execCommand js/document "copy")
      (.removeChild (.-body js/document) el))))

(defn- copy-curl! [entry]
  (let [id (:id entry)]
    (copy-text! (entry->curl entry))
    (reset! curl-copied* id)
    (js/setTimeout #(when (= id @curl-copied*) (reset! curl-copied* nil)) 1500)))

(defn- redact-request-headers-for-display [headers]
  (into (sorted-map)
        (map (fn [[k v]]
               (if (re-find #"(?i)^authorization$" (str k))
                 [k (cond
                      (re-find #"(?i)^token(\s|$)" (str v)) "token ***"
                      (re-find #"(?i)^basic(\s|$)" (str v)) "Basic ***"
                      :else "***")]
                 [k v]))
             headers)))

(defn- perf-request-headers-view [request-headers]
  (when (seq request-headers)
    [:div {:style {:margin-bottom "0.75em"}}
     [:h5 {:style {:margin-top 0}} (i18n/t :debug/perf-request-headers)]
     [headers-table (redact-request-headers-for-display request-headers)]]))

(defn- perf-headers-view [headers]
  (when (seq headers)
    [:div {:style {:margin-bottom "0.75em"}}
     [:h5 {:style {:margin-top 0}} (i18n/t :debug/perf-headers)]
     [headers-table headers]]))

(defn- perf-body-view [body]
  (when (seq body)
    [:div
     [:h5 (i18n/t :debug/perf-body)]
     [:pre {:style {:max-height "20em"
                    :overflow "auto"
                    :white-space "pre-wrap"
                    :word-break "break-word"
                    :margin-bottom 0}}
      body]]))

(defn- perf-redirect-banner [entry]
  (when (redirected? entry)
    [:div.alert.alert-info {:style {:margin-bottom "0.75em"}}
     [:strong (i18n/t :debug/perf-redirected)]
     (when (and (:redirect-from entry) (:redirect-url entry))
       [:div {:style {:margin-top "0.35em" :word-break "break-all"}}
        [:code (:redirect-from entry)]
        " → "
        [:code (:redirect-url entry)]])]))

(defn- copy-curl-button [entry]
  [:button.btn.btn-default.btn-sm
   {:type "button"
    :style {:margin-bottom "0.75em"}
    :title (i18n/t :debug/perf-copy-curl-help)
    :on-click (fn [e]
                (.stopPropagation e)
                (copy-curl! entry))}
   (if (= (:id entry) @curl-copied*)
     (i18n/t :debug/perf-curl-copied)
     (i18n/t :debug/perf-copy-curl))])

(defn- refetch-button [entry]
  (let [url (str (:url entry))
        busy? (contains? @refetching-urls* url)
        tag (api-tag url)
        label (case tag
                :api (i18n/t :debug/failed-refetch-api)
                :api-v2 (i18n/t :debug/failed-refetch-api-v2)
                (i18n/t :debug/failed-refetch))]
    [:button.btn.btn-primary.btn-sm
     {:type "button"
      :style {:margin-bottom "0.75em" :margin-left "0.5em"}
      :disabled (or busy? (string/blank? url))
      :title (i18n/t :debug/failed-refetch-help)
      :on-click (fn [e]
                  (.stopPropagation e)
                  (refetch-url! url))}
     (if busy?
       (i18n/t :debug/failed-refetching)
       label)]))

(defn- perf-entry-details [entry]
  (let [req-headers (:request-headers entry)
        resp-headers (response-headers-for-display entry)
        body (:body-preview entry)]
    [:div
     [:div {:style {:display "flex" :flex-wrap "wrap" :align-items "center"}}
      [copy-curl-button entry]
      (when (and (= "madek" (entry-kind entry))
                 (api-tag (:url entry)))
        [refetch-button entry])]
     (when (:cloudflare-challenge entry)
       [:div.alert.alert-warning {:style {:margin-bottom "0.75em"}}
        (i18n/t :debug/perf-cloudflare-challenge)])
     [perf-redirect-banner entry]
     (if (or (seq req-headers) (seq resp-headers) (seq body)
             (redirected? entry))
       [:div
        [perf-request-headers-view req-headers]
        [perf-headers-view resp-headers]
        [perf-body-view body]]
       [:p.text-muted {:style {:margin 0}}
        (i18n/t :debug/perf-no-details)])]))

(defn- response-panel [title entry]
  [:div {:style {:flex "1 1 0"
                 :min-width "16em"
                 :border "1px solid #ddd"
                 :padding "0.75em"
                 :background "#fff"}}
   [:h5 {:style {:margin-top 0}} title]
   (cond
     (nil? entry)
     [:p.text-muted {:style {:margin 0}}
      (i18n/t :debug/failed-no-equivalent)]

     (:synthetic entry)
     [:div
      [:div.alert.alert-info {:style {:margin-bottom "0.75em"}}
       (i18n/t :debug/failed-synthetic-note)]
      [:p {:style {:margin-bottom "0.5em"}}
       [:code (str (:method entry) " " (i18n/t :debug/failed-synthetic-status))]]
      [:p {:style {:word-break "break-all" :margin-bottom "0.75em"}}
       [:code (:url entry)]]
      [:div {:style {:display "flex" :flex-wrap "wrap" :align-items "center"}}
       [copy-curl-button entry]
       [refetch-button entry]]
      [perf-request-headers-view (:request-headers entry)]]

     :else
     [:div
      [:p {:style {:margin-bottom "0.5em"}}
       [:code (str (:method entry) " " (:status entry))]
       " · " [:span.text-muted (str (:ms entry) " ms")]]
      [:p {:style {:word-break "break-all" :margin-bottom "0.75em"}}
       [:code (:url entry)]]
      [perf-entry-details entry]])])

(defn- perf-detail-row [entry]
  [:tr.perf-detail
   [:td {:col-span 8 :style {:background "#f9f9f9"}}
    [perf-entry-details entry]]])

(defn- perf-row [{:keys [id kind at method url status ms thread auth
                         cloudflare-challenge] :as entry}]
  (let [expanded? (contains? @perf-expanded* id)
        auth-label (if (string/blank? (str auth)) "none" (str auth))
        was-redirected? (redirected? entry)]
    [:tbody
     [:tr {:class (cond-> []
                    (failed-status? status) (conj "danger")
                    (and (number? ms) (>= ms SLOW-MS)
                         (not (failed-status? status))) (conj "warning")
                    cloudflare-challenge (conj "warning"))
           :style {:cursor "pointer"}
           :title (i18n/t :debug/perf-click-expand)
           :on-click #(toggle-perf-expand! id)}
      [:td [:code (format-time at)]]
      [:td kind]
      [:td method]
      [:td
       status
       (when was-redirected?
         [:span.label.label-info {:style {:margin-left "0.4em"}}
          (i18n/t :debug/perf-redirected-label)])
       (when cloudflare-challenge
         [:span.label.label-warning {:style {:margin-left "0.4em"}}
          "Cloudflare"])]
      [:td [:code auth-label]]
      [:td {:style {:text-align "right"}} [:strong ms]]
      [:td.text-muted thread]
      [:td {:style {:word-break "break-all"}}
       (if expanded? "▾ " "▸ ")
       url
       (when (and was-redirected? (:redirect-url entry))
         [:div.text-muted {:style {:margin-top "0.2em" :font-size "0.9em"}}
          "→ " [:code (:redirect-url entry)]])]
     ]
     (when expanded?
       [perf-detail-row entry])]))

(defn- select-filter [atom* opts]
  [:select.form-control.input-sm
   {:value (if (keyword? @atom*) (name @atom*) (str @atom*))
    :on-change #(let [v (.. % -target -value)]
                  (reset! atom* (if (= "all" v) :all v)))}
   (for [[value label] opts]
     ^{:key (str value)}
     [:option {:value value} label])])

(defn- perf-controls [entries]
  (let [routes (available-routes entries)
        statuses (available-statuses entries)]
    [:div {:style {:margin-bottom "1em"}}
     [:div.form-inline {:style {:margin-bottom "0.5em"}}
      [:input.form-control.input-sm
       {:type :search
        :style {:min-width "14em"}
        :placeholder (i18n/t :debug/perf-filter)
        :value @perf-filter*
        :on-change #(reset! perf-filter* (.. % -target -value))}]
      " "
      [select-filter perf-kind*
       [["all" (i18n/t :debug/perf-kind-all)]
        ["madek" (i18n/t :debug/perf-kind-madek)]
        ["local" (i18n/t :debug/perf-kind-local)]]]
      " "
      [select-filter perf-api*
       [["all" (i18n/t :debug/perf-api-all)]
        ["api" "api"]
        ["api-v2" "api-v2"]
        ["other" (i18n/t :debug/perf-api-other)]]]
      " "
      [select-filter perf-status*
       (into [["all" (i18n/t :debug/perf-status-all)]
              ["not-2xx" (i18n/t :debug/perf-status-not-2xx)]]
             (map (fn [s] [s s]) statuses))]
      " "
      [select-filter perf-route*
       (into [["all" (i18n/t :debug/perf-route-all)]]
             (map (fn [r] [r r]) routes))]]
     [:div.form-inline
      [:label.checkbox-inline
       [:input {:type :checkbox
                :checked @perf-sort-by-duration*
                :on-change #(swap! perf-sort-by-duration* not)}]
       " " (i18n/t :debug/perf-sort-by-duration)]
      " "
      [:label.checkbox-inline
       [:input {:type :checkbox
                :checked @perf-auto-refresh*
                :on-change #(swap! perf-auto-refresh* not)}]
       " " (i18n/t :debug/perf-auto-refresh)]
      " "
      [:button.btn.btn-default.btn-sm {:on-click fetch-perf!}
       (i18n/t :debug/perf-refresh)]
      " "
      [:button.btn.btn-default.btn-sm {:on-click clear-perf!}
       (i18n/t :debug/clear-logs)]]]))

(defn- performance-render []
  (let [all @perf-entries*
        entries (visible-entries)]
    [:div.content
     [perf-controls all]
     [perf-summary entries]
     [:p.text-muted {:style {:margin-top "-0.5em"}}
      (i18n/t :debug/perf-click-expand)]
     (if (seq entries)
       [:table.table.table-condensed.table-hover
        [:thead
         [:tr
          [:th (i18n/t :debug/perf-time)]
          [:th (i18n/t :debug/perf-kind)]
          [:th (i18n/t :debug/perf-method)]
          [:th (i18n/t :debug/perf-status)]
          [:th (i18n/t :debug/perf-auth)]
          [:th {:style {:text-align "right"}} "ms"]
          [:th (i18n/t :debug/perf-thread)]
          [:th "URL"]]]
        (for [entry entries]
          ^{:key (:id entry)} [perf-row entry])]
       [:div.alert.alert-info
        [:p (i18n/t :debug/perf-empty)]])]))

(defn- failed-side-label [entry]
  (case (api-tag (:url entry))
    :api (i18n/t :debug/failed-side-api)
    :api-v2 (i18n/t :debug/failed-side-api-v2)
    (i18n/t :debug/failed-side-failed)))

(defn- failed-equiv-label [entry expected-tag]
  (case (or (when entry (api-tag (:url entry))) expected-tag)
    :api (i18n/t :debug/failed-side-api)
    :api-v2 (i18n/t :debug/failed-side-api-v2)
    (i18n/t :debug/failed-side-equivalent)))

(defn- failed-row [{:keys [entry equivalent]}]
  (let [id (:id entry)
        expanded? (contains? @failed-expanded* id)
        tag (api-tag (:url entry))
        want (opposite-api-tag tag)
        equiv-tag (or (when equivalent (api-tag (:url equivalent))) want)]
    [:div {:style {:margin-bottom "0.75em"
                   :border "1px solid #eee"
                   :border-radius "2px"}}
     [:div {:style {:cursor "pointer"
                    :padding "0.6em 0.75em"
                    :background (if (failed-status? (:status entry)) "#f2dede" "#f9f9f9")}
            :on-click #(toggle-failed-expand! id)}
      [:div {:style {:display "flex"
                     :justify-content "space-between"
                     :gap "1em"
                     :flex-wrap "wrap"}}
       [:div
        (if expanded? "▾ " "▸ ")
        [:code (format-time (:at entry))]
        " "
        [:strong (str (:method entry) " " (:status entry))]
        (when tag
          [:span.label.label-default {:style {:margin-left "0.5em"}}
           (name tag)])
        (when equivalent
          (if (:synthetic equivalent)
            [:span.label.label-warning {:style {:margin-left "0.4em"}}
             (i18n/t :debug/failed-has-synthetic
                     {:api (name (or equiv-tag :other))})]
            [:span.label.label-info {:style {:margin-left "0.4em"}}
             (i18n/t :debug/failed-has-equivalent
                     {:api (name (or equiv-tag :other))
                      :status (str (:status equivalent))})]))]
       [:div.text-muted {:style {:word-break "break-all"}}
        (:url entry)]]]
     (when expanded?
       [:div {:style {:padding "0.75em" :background "#f9f9f9"}}
        [:div {:style {:margin-bottom "0.75em"}}
         [:button.btn.btn-primary.btn-sm
          {:type "button"
           :disabled (or (contains? @refetching-urls* (str (:url entry)))
                         (contains? @refetching-urls* (str (:url equivalent))))
           :title (i18n/t :debug/failed-refetch-both-help)
           :on-click (fn [e]
                       (.stopPropagation e)
                       (refetch-both! entry equivalent))}
          (i18n/t :debug/failed-refetch-both)]]
        [:div {:style {:display "flex"
                       :gap "0.75em"
                       :flex-wrap "wrap"}}
         [response-panel (failed-side-label entry) entry]
         [response-panel
          (if (:synthetic equivalent)
            (i18n/t :debug/failed-side-synthetic
                    {:api (name (or equiv-tag :other))})
            (failed-equiv-label equivalent want))
          equivalent]]])]))

(defn- failed-controls []
  [:div {:style {:margin-bottom "1em"}}
   [:div.form-inline
    [:label.checkbox-inline
     [:input {:type :checkbox
              :checked @perf-auto-refresh*
              :on-change #(swap! perf-auto-refresh* not)}]
     " " (i18n/t :debug/perf-auto-refresh)]
    " "
    [:button.btn.btn-default.btn-sm {:on-click fetch-perf!}
     (i18n/t :debug/perf-refresh)]
    " "
    [:button.btn.btn-default.btn-sm {:on-click clear-perf!}
     (i18n/t :debug/clear-logs)]]
   (when-let [msg @refetch-message*]
     [:p.text-muted {:style {:margin "0.5em 0 0"}} msg])])

(defn- failed-render []
  (let [pairs (failed-pairs)]
    [:div.content
     [failed-controls]
     [:p.text-muted (i18n/t :debug/failed-intro)]
     (if (seq pairs)
       [:div
        [:p.text-muted
         (i18n/t :debug/failed-summary {:count (count pairs)})]
        (for [{:keys [entry] :as pair} pairs]
          ^{:key (:id entry)} [failed-row pair])]
       [:div.alert.alert-info
        [:p (i18n/t :debug/failed-empty)]])]))

(defn- auto-refresh-content [render-fn]
  (let [timer (atom nil)]
    (reagent/create-class
      {:component-did-mount
       (fn [_]
         (fetch-perf!)
         (reset! timer (js/setInterval #(when @perf-auto-refresh* (fetch-perf!))
                                       1000)))
       :component-will-unmount
       (fn [_]
         (some-> @timer js/clearInterval))
       :reagent-render render-fn})))

(defn performance-content []
  (auto-refresh-content performance-render))

(defn failed-content []
  (auto-refresh-content failed-render))

(defn open-failed-requests!
  "Navigate to Debug → Failed requests (used from the download view)."
  []
  (reset! active-tab* :failed)
  (accountant/navigate! "/debug"))

(defn- tab [k label]
  [:li {:class (when (= @active-tab* k) "active")}
   [:a {:href "#"
        :on-click (fn [e]
                    (.preventDefault e)
                    (reset! active-tab* k))}
    label]])

(defn content []
  (let [perf? (:debug-enabled @state/electron-main-db)
        tab* (let [t @active-tab*]
               (if (and (not perf?) (#{:performance :failed} t))
                 :state
                 t))]
    [:div
     [:ul.nav.nav-tabs {:style {:margin-bottom "1em"}}
      [tab :state (i18n/t :debug/state)]
      [tab :logs (i18n/t :debug/app-logs)]
      (when perf?
        [tab :performance (i18n/t :debug/performance)])
      (when perf?
        [tab :failed (i18n/t :debug/failed)])]
     (case tab*
       :logs [logs-content]
       :performance (if perf? [performance-content] [state-content])
       :failed (if perf? [failed-content] [state-content])
       [state-content])]))

(defn page []
  [:div.page.debug
   [breadcrumb/page-breadcrumb (i18n/t :debug/title)]
   [content]
   ])
