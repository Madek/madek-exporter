(ns madek.app.front.utils.madek-url
  "Pure URL helpers shared by the connection/help UI and JVM tests."
  (:require
   [clojure.string :as string]))

(def default-madek-url "https://medienarchiv.zhdk.ch")

(defn- presence [s]
  (when-let [t (some-> s str string/trim not-empty)]
    t))

(defn tokens-url
  "Build `{base}/my/tokens`. Prefer the connection-form URL (what the user
  typed), then an established connection URL, then the default.

  JVM startup seeds connection.url with staging even before login, so the
  form URL must win on the connection page."
  ([form-url connection-url]
   (tokens-url form-url connection-url default-madek-url))
  ([form-url connection-url fallback]
   (let [base (or (presence form-url)
                  (presence connection-url)
                  (presence fallback)
                  default-madek-url)]
     (str (string/replace base #"/+$" "") "/my/tokens"))))
