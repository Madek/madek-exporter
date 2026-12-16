(ns madek.app.front.download.step1
  (:refer-clojure :exclude [str keyword])
  (:require
    [madek.app.front.utils :refer [str keyword deep-merge presence]]
    [madek.app.front.utils.form :as form-utils]
    [madek.app.front.i18n :as i18n]
    [madek.app.front.download.download :refer [entity-export-line-component]]
    [madek.app.front.download.session :as session]
    [madek.app.front.request :as request]

    [reagent.core :as reagent]
    [fipp.edn :refer [pprint]]
    [reagent.ratom :as ratom :refer [reaction]]
    [madek.app.front.state :as state]
    [madek.app.front.env]
    [madek.app.front.bridge :as bridge]
    [inflections.core :as inflections]
    [cljs.core.async :refer [timeout]]
    )
  (:require-macros
    [cljs.core.async.macros :refer [go]])
  (:import
    [goog Uri]
    ))

(def uuid-re #"[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

(def path-uuid-regex
  (re-pattern
    (str "^/(sets|entries)/(" (.-source uuid-re) ")$")))

(def path-entity-regex #"^/(sets|entries)/([^/]+)$")

(def form-data* (reaction (-> @state/client-db :download :pre-check-form)))

(def resolve-seq* (atom 0))

(defn- connection-uri []
  (when-let [url (-> @state/jvm-main-db :connection :url presence)]
    (Uri. url)))

(defn- same-connection-host? [uri]
  (when-let [connection-url (connection-uri)]
    (and (= (.getDomain uri) (.getDomain connection-url))
         (= (.getPort uri) (.getPort connection-url))
         (= (.getScheme uri) (.getScheme connection-url)))))

(defn- dissect-url [url]
  (when-let [url (presence url)]
    (let [uri (Uri. url)
          path (.getPath uri)
          uuid-match (re-matches path-uuid-regex path)
          entity-match (re-matches path-entity-regex path)]
      {:url url
       :uri uri
       :domain (.getDomain uri)
       :schme (.getScheme uri)
       :port (.getPort uri)
       :path path
       :path-dissected uuid-match
       :entity-segment (or (second uuid-match) (second entity-match))
       :entity-id-raw (or (get uuid-match 2) (get entity-match 2))
       :uuid? (boolean uuid-match)
       :entity-type (when-let [seg (or (second uuid-match) (second entity-match))]
                      (-> seg inflections/singular keyword))})))

(def data*
  (reaction
    (when-let [dissected (dissect-url (-> @form-data* :url presence))]
      {:target-directory (:target-directory @form-data*)
       :url (:url dissected)
       :speaking-url (-> @form-data* :speaking-url presence)
       :domain (:domain dissected)
       :schme (:schme dissected)
       :port (:port dissected)
       :path (:path dissected)
       :path-dissected (:path-dissected dissected)
       :entity-type (:entity-type dissected)
       :entity-id (when (:uuid? dissected) (:entity-id-raw dissected))})))

(def url-valid?*
  (reaction
    (boolean
      (when-let [dissected (dissect-url (-> @form-data* :url presence))]
        (and (:uuid? dissected)
             (#{:set :entry} (:entity-type dissected))
             (same-connection-host? (:uri dissected)))))))

(def target-dir-valid?*
  (reaction (-> @form-data* :target-directory presence boolean)))

(def form-valid?*
  (reaction (and @url-valid?* @target-dir-valid?*
                 (not (:resolving-url? @form-data*))
                 (not (:resolve-error @form-data*)))))

(def set-value
  (form-utils/create-update-form-data-setter
    state/client-db
    [:download :pre-check-form]))

(defn- clear-speaking-resolution! []
  (set-value :speaking-url nil)
  (set-value :resolve-error nil)
  (set-value :resolving-url? false))

(defn- apply-speaking-resolution! [speaking-url body]
  (let [uuid-url (or (:uuid-url body) (get body "uuid-url"))]
    (set-value :speaking-url speaking-url)
    (set-value :url uuid-url)
    (set-value :resolve-error nil)
    (set-value :resolving-url? false)))

(defn- resolve-speaking-url! [url]
  (let [seq-id (swap! resolve-seq* inc)]
    (set-value :resolving-url? true)
    (set-value :resolve-error nil)
    (go
      (<! (timeout 350))
      (when (= seq-id @resolve-seq*)
        (request/send-off
          {:method :post
           :json-params {:url url}
           :path "/download/resolve-url"}
          {:title (i18n/t :download/resolve-url-req)
           :show_response_error_modal false
           :autoremove-on-success true}
          :callback
          (fn [resp]
            (when (= seq-id @resolve-seq*)
              (if (request/response-success? resp)
                (apply-speaking-resolution! url (:body resp))
                (do (set-value :resolving-url? false)
                    (set-value :speaking-url nil)
                    (set-value :resolve-error
                               (or (request/response-error-message resp)
                                   (i18n/t :download/resolve-url-failed))))))))))))

(defn- on-url-change [v]
  (session/on-url-edited! v)
  (let [dissected (dissect-url v)]
    (cond
      (and dissected
           (not (:uuid? dissected))
           (#{:set :entry} (:entity-type dissected))
           (same-connection-host? (:uri dissected)))
      (do (swap! resolve-seq* inc)
          (set-value :speaking-url nil)
          (set-value :url v)
          (resolve-speaking-url! v))

      (:uuid? dissected)
      (do (swap! resolve-seq* inc)
          (clear-speaking-resolution!)
          (set-value :url v))

      :else
      (do (swap! resolve-seq* inc)
          (clear-speaking-resolution!)
          (set-value :url v)))))

(defn initialize-form-data []
  (set-value :target-directory
             (-> @state/jvm-main-db :download :target-directory))
  (when-let [url (-> @form-data* :url presence)]
    (on-url-change url)))

(defn submit []
  (session/note-submitted-urls!
    [(:url @data*)
     (:speaking-url @data*)
     (:url @form-data*)
     (:speaking-url @form-data*)])
  (let [req {:method :post
             :json-params @data*
             :path "/download/step1"}]
    (request/send-off
      req {:title (i18n/t :download/step1-req)})))

(defn url-input-component []
  [:div.form-group
   {:class (when-not (or @url-valid?*
                         (:resolving-url? @form-data*)
                         (let [d (dissect-url (:url @form-data*))]
                           (and d (not (:uuid? d)) (same-connection-host? (:uri d)))))
             "has-error")}
   [:label {:for "url"} (i18n/t :download/url-label)]
   (when-let [speaking (-> @form-data* :speaking-url presence)]
     [:p.help-block
      [:span.text-muted (i18n/t :download/speaking-url-label) " "]
      [:a {:href speaking
           :on-click (fn [e]
                       (.preventDefault e)
                       (bridge/open-external speaking))}
       speaking]])
   [:input.form-control {:type "url"
                         :id "url"
                         :placeholder "https://your-madek-server/sets/UUID"
                         :value (:url @form-data*)
                         :on-change #(on-url-change (-> % .-target .-value presence))}]
   [:p.help-block
    (i18n/t :download/url-help-host)]
   [:p.help-block
    (i18n/t :download/url-help-uuid-before)
    [:strong [:em (i18n/t :download/url-help-uuid-em)]]
    (i18n/t :download/url-help-uuid-after)]
   (when (:resolving-url? @form-data*)
     [:p.help-block.text-muted (i18n/t :download/resolve-url-pending)])
   (when-let [err (:resolve-error @form-data*)]
     [:p.help-block.text-danger
      [:strong (i18n/t :download/resolve-url-failed-prefix) err]])])

(defn choose-target-directory []
  (let [current (:target-directory @form-data*)]
    (-> (bridge/choose-directory current)
        (.then (fn [path]
                 (when (presence path)
                   (set-value :target-directory path)))))))

(defn target-dir-input-component []
  [:div.form-group
   {:class (when-not @target-dir-valid?* "has-error")}
   [:label {:for :target-directory} (i18n/t :download/target-dir)]
   [:div.input-group
    [:input.form-control {:type :text
                          :id :target-directory
                          :value (:target-directory @form-data*)
                          :on-change #(set-value
                                        :target-directory (-> % .-target .-value presence))}]
    [:span.input-group-btn
     [:button.btn.btn-default
      {:type :button
       :on-click choose-target-directory}
      (i18n/t :download/target-dir-browse)]]]
   [:p.help-block
    (i18n/t :download/target-dir-help)]])

(defn debug-component []
  [:div.debug
   (when (:debug @state/client-db)
     [:div.debug
      [:h3 (i18n/t :debug/title)]
      [:section.data
       [:h4 "form-data*"]
       [:pre (with-out-str (pprint @form-data*))]]
      [:section.data
       [:h4 "data*"]
       [:pre (with-out-str (pprint @data*))]]])])

(defn component []
  (reagent/create-class
    {:component-will-mount initialize-form-data
     :render (fn []
               [:section.pre-download-check
                [:h2 (i18n/t :download/step1-title)]
                [entity-export-line-component]
                [:section.form
                 [url-input-component]
                 [target-dir-input-component]
                 [:div.form-actions.action-buttons
                  [:a.btn.btn-link
                   {:href "/connection"}
                   (i18n/t :download/back-connection)]
                  [:button.btn.btn-primary
                   (merge
                     {:on-click submit}
                     (when (not @form-valid?*) {:disabled true}))
                   (i18n/t :download/continue-step2)]]]
                [debug-component]])}))
