(ns madek.app.front.debug
  (:require-macros
    [cljs.core.async.macros :refer [go]])
  (:require
    [cljs-http.client :as http]
    [cljs.core.async :refer [<!]]
    [fipp.edn :refer [pprint]]
    [reagent.core :as reagent]
    [madek.app.front.breadcrumb :as breadcrumb]
    [madek.app.front.i18n :as i18n]
    [madek.app.front.state :as state]
    [clojure.string]
    [clojure.walk]
    ))

(defonce active-tab* (reagent/atom :state))

(defn fix-path [path]
  (clojure.string/replace path #"^/\w:" ""))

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

;;; performance ;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

(def ^:private SLOW-MS 1000)

(def ^:private MAX-ROWS 500)

(defonce perf-entries* (reagent/atom []))

(defonce perf-kind* (reagent/atom :all))

(defonce perf-filter* (reagent/atom ""))

(defonce perf-sort-by-duration* (reagent/atom false))

(defonce perf-auto-refresh* (reagent/atom true))

(defonce perf-expanded* (reagent/atom #{}))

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
      (reset! perf-expanded* #{})))

(defn- format-time [at]
  (.format (js/moment at) "HH:mm:ss.SSS"))

(defn- toggle-perf-expand! [id]
  (swap! perf-expanded*
         (fn [ids]
           (if (contains? ids id)
             (disj ids id)
             (conj ids id)))))

(defn- matches-perf-filter? [term entry]
  (or (empty? term)
      (some #(clojure.string/includes?
              (clojure.string/lower-case (str %))
              term)
            (concat
             ((juxt :kind :method :status :ms :thread :url :at :auth
                    :body-preview :cloudflare-challenge)
              entry)
             (map str (vals (:headers entry)))))))

(defn- visible-entries []
  (let [kind @perf-kind*
        term (clojure.string/lower-case (clojure.string/trim @perf-filter*))]
    (cond->> @perf-entries*
      (not= :all kind) (filter #(= (name kind) (:kind %)))
      (seq term) (filter #(matches-perf-filter? term %))
      true reverse
      @perf-sort-by-duration* (sort-by :ms >)
      true (take MAX-ROWS))))

(defn- perf-summary [entries]
  (let [ms (map :ms entries)]
    [:p.text-muted
     (i18n/t :debug/perf-summary
             {:count (count entries)
              :total (reduce + 0 ms)
              :max (if (seq ms) (apply max ms) 0)})]))

(defn- perf-headers-view [headers]
  (when (seq headers)
    [:div {:style {:margin-bottom "0.75em"}}
     [:h5 {:style {:margin-top 0}} (i18n/t :debug/perf-headers)]
     [:table.table.table-condensed {:style {:margin-bottom 0}}
      [:tbody
       (for [[k v] (sort-by (comp str first) headers)]
         ^{:key (str k)}
         [:tr
          [:th {:style {:width "30%" :white-space "nowrap"}} [:code (str k)]]
          [:td {:style {:word-break "break-all"}} (str v)]])]]]))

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

(defn- perf-detail-row [{:keys [headers body-preview cloudflare-challenge] :as entry}]
  [:tr.perf-detail
   [:td {:col-span 8 :style {:background "#f9f9f9"}}
    (when cloudflare-challenge
      [:div.alert.alert-warning {:style {:margin-bottom "0.75em"}}
       (i18n/t :debug/perf-cloudflare-challenge)])
    (if (or (seq headers) (seq body-preview))
      [:div
       [perf-headers-view headers]
       [perf-body-view body-preview]]
      [:p.text-muted {:style {:margin 0}}
       (i18n/t :debug/perf-no-details)])]])

(defn- perf-row [{:keys [id kind at method url status ms thread auth
                         cloudflare-challenge] :as entry}]
  (let [expanded? (contains? @perf-expanded* id)
        auth-label (if (clojure.string/blank? (str auth)) "none" (str auth))]
    [:tbody
     [:tr {:class (cond-> []
                    (>= ms SLOW-MS) (conj "danger")
                    cloudflare-challenge (conj "warning"))
           :style {:cursor "pointer"}
           :title (i18n/t :debug/perf-click-expand)
           :on-click #(toggle-perf-expand! id)}
      [:td [:code (format-time at)]]
      [:td kind]
      [:td method]
      [:td
       status
       (when cloudflare-challenge
         [:span.label.label-warning {:style {:margin-left "0.4em"}}
          "Cloudflare"])]
      [:td [:code auth-label]]
      [:td {:style {:text-align "right"}} [:strong ms]]
      [:td.text-muted thread]
      [:td {:style {:word-break "break-all"}}
       (if expanded? "▾ " "▸ ")
       url]]
     (when expanded?
       [perf-detail-row entry])]))

(defn- perf-controls []
  [:div {:style {:margin-bottom "1em"}}
   [:div.form-inline {:style {:margin-bottom "0.5em"}}
    [:input.form-control.input-sm
     {:type :search
      :style {:min-width "16em"}
      :placeholder (i18n/t :debug/perf-filter)
      :value @perf-filter*
      :on-change #(reset! perf-filter* (.. % -target -value))}]
    " "
    [:select.form-control.input-sm
     {:value (name @perf-kind*)
      :on-change #(reset! perf-kind* (keyword (.. % -target -value)))}
     [:option {:value "all"} (i18n/t :debug/perf-kind-all)]
     [:option {:value "madek"} (i18n/t :debug/perf-kind-madek)]
     [:option {:value "local"} (i18n/t :debug/perf-kind-local)]]
    " "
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
     (i18n/t :debug/clear-logs)]]])

(defn- performance-render []
  (let [entries (visible-entries)]
    [:div.content
     [perf-controls]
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

(defn performance-content []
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
       :reagent-render performance-render})))

(defn- tab [k label]
  [:li {:class (when (= @active-tab* k) "active")}
   [:a {:href "#"
        :on-click (fn [e]
                    (.preventDefault e)
                    (reset! active-tab* k))}
    label]])

(defn content []
  (let [perf? (:debug-enabled @state/electron-main-db)]
    [:div
     [:ul.nav.nav-tabs {:style {:margin-bottom "1em"}}
      [tab :state (i18n/t :debug/state)]
      [tab :logs (i18n/t :debug/app-logs)]
      (when perf?
        [tab :performance (i18n/t :debug/performance)])]
     (case @active-tab*
       :logs [logs-content]
       :performance (if perf? [performance-content] [state-content])
       [state-content])]))

(defn page []
  [:div.page.debug
   [breadcrumb/page-breadcrumb (i18n/t :debug/title)]
   [content]
   ])
