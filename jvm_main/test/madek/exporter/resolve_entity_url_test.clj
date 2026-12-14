(ns madek.exporter.resolve-entity-url-test
  (:require
   [clojure.java.io :as io]
   [clojure.test :refer [deftest is testing]]
   [madek.exporter.export.resolve-entity-url :as resolve-entity-url]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils]))

;;; Fixtures captured from medienarchiv.zhdk.ch (trimmed React props).

(def ^:private base "https://medienarchiv.zhdk.ch")

(def ^:private set-uuid "8f29f690-da5f-491d-9b43-d9cefa70c759")
(def ^:private set-uuid-url (str base "/sets/" set-uuid))

(def ^:private set-speaking "festivalarchive_viper_experimental")
(def ^:private set-speaking-url (str base "/sets/" set-speaking))
(def ^:private set-speaking-uuid "bc731f16-047a-4425-bdea-dfe43cad829c")
(def ^:private set-speaking-uuid-url (str base "/sets/" set-speaking-uuid))

(def ^:private entry-speaking "katalog_viper_basel_2003")
(def ^:private entry-speaking-url (str base "/entries/" entry-speaking))
(def ^:private entry-uuid "84a381dc-8566-4a1d-8cf5-418d7cb4ec33")
(def ^:private entry-uuid-url (str base "/entries/" entry-uuid))

(def ^:private media-preview-url
  (str base "/media/571740af-e5ec-4c45-91c5-c934ff696b4b.jpg"))

(def ^:private canonical-base "https://zhdk.medienarchiv.ch")
(def ^:private entry-speaking-canonical-url
  (str canonical-base "/entries/" entry-speaking))

(defn- fixture-html [name]
  (slurp (io/resource (str "madek-html/" name))))

(defn- with-connection [conn-url f]
  (let [prev @state/db]
    (try
      (swap! state/db assoc :connection
             {:url conn-url
              :http-options (utils/options-to-http-options
                             {:api-token "test-token"})})
      (f)
      (finally
        (reset! state/db prev)))))

(defn- with-medienarchiv-connection [f]
  (with-connection base f))

(deftest parse-entity-path-medienarchiv-urls
  (testing "UUID set URL"
    (is (= {:entity-type :set
            :entity-id set-uuid
            :uuid? true
            :entity-segment "sets"}
           (select-keys (resolve-entity-url/parse-entity-path set-uuid-url)
                        [:entity-type :entity-id :uuid? :entity-segment]))))
  (testing "speaking set URL"
    (is (= {:entity-type :set
            :entity-id set-speaking
            :uuid? false
            :entity-segment "sets"}
           (select-keys (resolve-entity-url/parse-entity-path set-speaking-url)
                        [:entity-type :entity-id :uuid? :entity-segment]))))
  (testing "speaking entry URL"
    (is (= {:entity-type :entry
            :entity-id entry-speaking
            :uuid? false
            :entity-segment "entries"}
           (select-keys (resolve-entity-url/parse-entity-path entry-speaking-url)
                        [:entity-type :entity-id :uuid? :entity-segment]))))
  (testing "media preview URL is not a set/entry path"
    (is (nil? (resolve-entity-url/parse-entity-path media-preview-url)))))

(deftest extract-uuid-from-medienarchiv-html-fixtures
  (testing "speaking set resolves to page Collection uuid (not child thumbnail)"
    (let [html (fixture-html "sets-festivalarchive_viper_experimental.html")]
      (is (= set-speaking-uuid
             (resolve-entity-url/extract-entity-uuid-from-html html :set)))
      (is (re-find (re-pattern set-uuid) html)
          "fixture still contains the child set uuid used as a distractor")))
  (testing "UUID set page HTML still exposes the same Collection uuid"
    (is (= set-uuid
           (resolve-entity-url/extract-entity-uuid-from-html
            (fixture-html "sets-8f29f690-da5f-491d-9b43-d9cefa70c759.html")
            :set))))
  (testing "speaking entry resolves to MediaEntry uuid"
    (let [html (fixture-html "entries-katalog_viper_basel_2003.html")]
      (is (= entry-uuid
             (resolve-entity-url/extract-entity-uuid-from-html html :entry)))
      (is (re-find #"571740af-e5ec-4c45-91c5-c934ff696b4b" html)
          "entry page references the media preview image id")))
  (testing "reversed uuid/type key order still resolves"
    (is (= entry-uuid
           (resolve-entity-url/extract-entity-uuid-from-html
            (str "{\"uuid\":\"" entry-uuid "\",\"type\":\"MediaEntry\"}")
            :entry)))))

(deftest resolve-url-medienarchiv-cases
  (with-medienarchiv-connection
    (fn []
      (testing "UUID set URL is returned as-is (no HTML fetch)"
        (is (= {:url set-uuid-url
                :uuid-url set-uuid-url
                :entity-id set-uuid
                :entity-type :set
                :speaking false}
               (resolve-entity-url/resolve-url set-uuid-url))))

      (testing "speaking set URL greps Collection uuid from HTML"
        (with-redefs [request-log/http-get
                      (fn [url opts]
                        (is (= set-speaking-url url))
                        (is (false? (:follow-redirects opts)))
                        {:status 200
                         :body (fixture-html
                                "sets-festivalarchive_viper_experimental.html")})]
          (is (= {:url set-speaking-url
                  :uuid-url set-speaking-uuid-url
                  :entity-id set-speaking-uuid
                  :entity-type :set
                  :speaking true}
                 (resolve-entity-url/resolve-url set-speaking-url)))))

      (testing "speaking entry URL greps MediaEntry uuid from HTML"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (is (= entry-speaking-url url))
                        {:status 200
                         :body (fixture-html
                                "entries-katalog_viper_basel_2003.html")})]
          (is (= {:url entry-speaking-url
                  :uuid-url entry-uuid-url
                  :entity-id entry-uuid
                  :entity-type :entry
                  :speaking true}
                 (resolve-entity-url/resolve-url entry-speaking-url)))))

      (testing "307 to canonical host is followed with a second authenticated GET"
        (let [calls (atom [])]
          (with-redefs [request-log/http-get
                        (fn [url opts]
                          (swap! calls conj url)
                          (is (false? (:follow-redirects opts)))
                          (is (= "token test-token"
                                 (get-in opts [:headers "authorization"])))
                          (cond
                            (= url entry-speaking-url)
                            {:status 307
                             :headers {"Location" entry-speaking-canonical-url}
                             :body "<html>Temporary Redirect</html>"}

                            (= url entry-speaking-canonical-url)
                            {:status 200
                             :body (fixture-html
                                    "entries-katalog_viper_basel_2003.html")}

                            :else
                            (throw (ex-info "unexpected url" {:url url}))))]
            (is (= {:url entry-speaking-url
                    :uuid-url entry-uuid-url
                    :entity-id entry-uuid
                    :entity-type :entry
                    :speaking true}
                   (resolve-entity-url/resolve-url entry-speaking-url)))
            (is (= [entry-speaking-url entry-speaking-canonical-url] @calls)))))

      (testing "Cloudflare block after redirect reports VPN hint"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (if (= url entry-speaking-url)
                          {:status 307
                           :headers {"Location" entry-speaking-canonical-url}
                           :body ""}
                          {:status 403
                           :headers {"Server" "cloudflare"}
                           :body "<title>Attention Required! | Cloudflare</title>"}))]
          (is (thrown-with-msg?
               clojure.lang.ExceptionInfo
               #"blocked.*VPN"
               (resolve-entity-url/resolve-url entry-speaking-url)))))

      (testing "canonical host alias is accepted when connected via short host"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (is (= entry-speaking-canonical-url url))
                        {:status 200
                         :body (fixture-html
                                "entries-katalog_viper_basel_2003.html")})]
          (is (= entry-uuid
                 (:entity-id
                  (resolve-entity-url/resolve-url entry-speaking-canonical-url))))))

      (testing "media preview URL is rejected"
        (is (thrown-with-msg?
             clojure.lang.ExceptionInfo
             #"sets/… or /entries"
             (resolve-entity-url/resolve-url media-preview-url)))))))
